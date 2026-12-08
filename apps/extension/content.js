/* =============================================================================
 * apps/extension/content.js —— 自包含内容脚本(含屏幕内调试面板)
 * -----------------------------------------------------------------------------
 * 为什么是"自包含"的:
 *   扩展目前没有打包流程(沙箱下不跑 npm),而 content script 不能 import。
 *   因此把 M1 验证过的逻辑(倍速控制 + 结束检测 + 推进 + 看门狗)内联在此。
 *   逻辑本身与 packages/core 里已测试的实现保持一致;M2 联调通过后,
 *   引入打包工具时再把内联逻辑替换为 import。
 *
 * 为什么带一个屏幕内面板:
 *   M2 要解决的 4 个未知全部发生在浏览器里,而超星有 4 层 iframe,
 *   在十几个 frame 的控制台里找日志极其低效。面板直接把状态画在页面上,
 *   一次截图就能定位问题。
 *
 * 合规边界(与整体设计一致,不可越线):
 *   只做等价于"人手点击播放/点下一节"的真实操作;
 *   不调用任何上报接口,不修改任何进度数据,不拖动进度条。
 * ========================================================================== */

(async function main() {
  'use strict';

  /* ==================== 常量:全部来自真机探测 ==================== */
  const SEL = {
    video: 'video#video_html5_api',
    videoFallbacks: ['video.vjs-tech', 'video'],
    rateRoot: '.vjs-playback-rate',
    rateItems: '.vjs-menu-item',
    nextLesson: '#prevNextFocusNext',
    nextFallbacks: ['.nextChapter', '.nextbutton'],
  };

  const PLAYER_FRAME_RE = /\/ananas\/modules\/video\//i;

  /* ===== 代码版本标识 =====
   * 用途:连续多轮排查中出现过"用户改了扩展、但浏览器仍在跑旧 content script"
   * 的情况,而旧代码的日志与新代码相似,极难分辨,白白浪费了数轮排查。
   * 因此:面板标题与启动日志都显示版本号 —— 用户看一眼就知道挂的是哪一版。
   *   改代码时**请同步上调这个数字**。 */
  const EXT_VERSION = 'v2.11';
  const IGNORED_FRAME_IDS = new Set([
    'reportFrame', 'popFrameId', 'hidePopFrameId', 'voteIframe', 'mindmap', 'ueditor_0',
  ]);

  /* ==================== 判定"这个节点没有视频"的三道闸门 ====================
   * 来自一次严重的真机事故(用户反馈:**每一节都被跳过,连有视频的节也逃不掉**)。
   *
   * 事故链条(用真机日志逐行可复现):
   *   ① content script 在 document_idle 注入,而播放器是**之后**才把 <video> 插进 DOM 的
   *      —— 日志实证:注入瞬间 `hasVideo=false`,0.2~0.4 秒后 MutationObserver 才捕获到。
   *      因此"注入那一刻就断定本节点没有视频"是**必然的误判**;
   *   ② 这个误判当场排好了 800ms 后点"下一节"的定时器,视频随后出现也**没有任何代码撤销它**;
   *   ③ 点击成功 → 写下"刚发生过推进"的跨 frame 交接标记 → 新节点在注入瞬间又读到它、
   *      又还没有视频 → 又判跳过 → 再点击…… 于是全程连跳,
   *      视频节连 0.2 秒的播放机会都没有(用户看到的就是"每一节都跳过")。
   *
   * 修复 = 三道闸门,缺一不可:
   *   ① 观察期(nodeAgeMs >= NONVIDEO_GRACE_MS):新节点先给视频加载的时间,不许立刻断定;
   *   ② 播放器 frame 永不跳过:本 frame 的 URL 就是播放器模块,只可能"视频还没插进来";
   *   ③ 动手前再验一次:本 frame / 后代子树 / 同标签页任意 frame 此刻有视频 → 取消跳过。
   *
   * 设计原则:**否决权优先**。只要有任何证据表明"这里应该有视频 / 这里有视频",
   * 就绝不点"下一节"。多等几秒的代价,远小于把一整节视频白白跳掉。 */
  const NONVIDEO_GRACE_MS = 3500;      // 新节点观察期:这段时间内不判定"没有视频"
  const VIDEO_BEAT_KEY = '__dsh_video_beat__';
  const VIDEO_BEAT_STALE_MS = 2500;    // "刚有人看到过视频"的新鲜窗口(节点切换期靠它兜住)
  /* 同一节点上的心跳兜底有效期(v2.7)。
   *
   * 为什么需要它 —— 一个真机事故(2026-09,用户日志):
   *   ```
   *   14:13:21 pause 事件 (ended=false, hidden=true)   ← 页面在后台
   *   ...每 5 秒重复:站点暂停 → 我们 play() → 站点再暂停...
   *   14:14:00 [blank] 当前节点不是视频 → 跳过(心跳=34s前)
   *   14:15:00 [blank] 当前节点不是视频 → 跳过(心跳=60s前)
   *   14:17:00 [blank] 当前节点不是视频 → 跳过(心跳=60s前)
   *   ```
   *   页面在后台时,Chrome 会把定时器节流到**约每分钟一次**(看门狗 1s → 1min),
   *   于是"心跳新鲜窗口 2.5 秒"这个判据**必然失效** —— 心跳最长也就"每分钟刷一次",
   *   其它 frame 一读就是"过期",三道闸门集体放行,**把正在播放的视频节点当成文档节点跳掉了**。
   *   用户看到的就是"视频没播就自动进入下一节"。
   *
   * 修法:不再只依赖时间新鲜度。心跳里记下**节点键**,只要"同一个节点上出现过视频",
   * 就一直算"有视频"—— 完全不受定时器节流影响。
   * 5 分钟这个兜底只用于一种情况:视频被站点彻底移除且再没有任何刷新
   * (正常的后台节流最坏是 1 分钟一次,离 5 分钟很远)。 */
  const VIDEO_BEAT_TTL_MS = 5 * 60 * 1000;
  const SKIP_LOCK_KEY = '__dsh_skip_lock__';
  const SKIP_LOCK_TTL = 8000;          // 同一节点在这个时间内只允许一个 frame 发起跳过

  const CONFIG = {
    targetRate: 2,          // 目标倍速(真机上限实测为 2)
    guardWaitMs: 3000,      // 播完后等待站点自然上报的时间
    /* 多视频章节的联播观察期。站点可能在 ended 后复用同一个 <video> 换源,
     * 也可能短暂清空 src/时长后再加载下一集;这些动作常晚于 3 秒上报等待。
     * 因此总观察时间取 guardWaitMs 与下面这项的较大值,期间持续检查,
     * 一旦确认已联播就取消章节推进。宁可多等几秒,也不能把同节后续视频跳掉。 */
    playlistWaitMs: 6000,
    playlistPollMs: 250,
    playlistButtonWaitMs: 10000,
    stallThresholdMs: 8000, // currentTime 停滞多久算卡死
    maxAdvances: 200,       // 单次会话最多推进次数(防失控翻页)
    maxStalls: 6,           // 单次会话最多卡死恢复次数
    maxResumeAttempts: 10,  // 意外暂停的自动恢复上限(防无限重试)
    maxStartAttempts: 8,    // 确保起播的最大尝试次数(约 8 秒)

    /* ---- 用户暂停的**归因窗口**(v2.6,毫秒)----
     * 用户点了页面之后,多久内到来的 pause 事件才算"这是他按的"。
     * 窗口刻意取短:太长会把站点自己的暂停也算到用户头上,
     * 那样程序就再也不自动恢复了(宁可少恢复也不抢用户操作 —— 但也不能反过来把
     * 站点的暂停误判成用户的,那会让自动化整体失效)。
     * 注意这只是**归因**窗口;一旦归因成功,停住的决定是**持久**的(见 S.userPausedHold)。 */
    userPauseAttribMs: 2000,

    /* ---- 已完成节点的跳过策略 ---- */
    skipCompleted: true,    // 是否跳过"已看完"的节点
    skipMinPosition: 0.98,  // 位置判据:播放位置 >= 时长 * 该比例才算"看完"
    maxConsecutiveSkips: 15,// 连续跳过上限:超过则停止并报警(防误判导致狂翻页)

    /* ---- "下一节"按钮找不到时的重试节奏(v2.5)----
     * 真实日志:视频播完后 3 秒去点"下一节",那一刻站点正在切视图,按钮确实不可见;
     * v2.4 却直接"一次性终止",整场自动化就此停住,而面板只丢下一句
     * "请把上面这行发给开发者" —— 既没说清原因,也没给出口。
     * 这三档延迟分别覆盖三种典型等待:换视图、渲染、站点自己的跳转。 */
    advanceRetryMs: [3000, 8000, 20000],

    /* 进入"等待视频"后,多久才允许判"本节点不是视频"(毫秒)。
     * 原实现写成 `tries === 12`(500ms × 12),把时间与轮询频率绑死;
     * 一旦为了省电调整轮询频率,判定时间就会**悄悄跟着变**(v2.5 踩到过)。
     * 改成按**真实毫秒**判断,频率怎么调都不影响语义。 */
    nonVideoWaitMs: 6000,

    /* 空壳 frame 的"仍在等待视频"提示间隔:20 分钟。
     * 原来 2 分钟一次,而真机里同一页面有 6 个 about:blank 子 frame
     * 各跑一份、一跑就是几小时 → 日志被这些重复提示刷满。 */
    longWaitNoticeMs: 20 * 60 * 1000,

    /* ---- 后台播放(v2.8,用户明确要求"它自己想办法播下去,不用我管")----
     * 背景:超星的规则是"页面不可见就暂停播放"。真机日志(2026-09)显示:
     *   ```
     *   19:09:19 视频已开始播放(第 1 个绑定,0:00s 处)   ← 后台里也能播起来
     *   19:09:29 pause 事件 (ended=false, hidden=true)   ← 10 秒后站点又暂停
     *   ...之后 71 分钟里视频一动不动(用户以为在刷课,其实白等)...
     *   ```
     * 关键观察:**`pause` 事件是事件驱动的,比被节流的定时器快得多**。
     * 后台标签页的定时器会被 Chrome 节流到约每分钟一次,但媒体事件照常派发 ——
     * 所以"一被暂停就立刻重试"比"等看门狗醒来再试"快几十倍。
     * 每次成功恢复都能真正播放一段时间(实测约 10 秒),因此持续重试是有效的。 */
    hiddenResume: true,             // 后台被站点暂停后,是否自动持续重试恢复
    /* 基础重试间隔(v2.10 从 2000 降到 1000)。
     * 真机日志里出现过"站点每 5 秒暂停一次"的时段,2 秒的死等意味着每个周期
     * 只剩 3 秒在播;降到 1 秒把这个损失减半。
     * 为什么不更低:sub-second 的 play/pause 反复切换既烧 CPU,外观上也更像异常行为;
     * 而"没进展就翻倍退避"已经能挡住真正的空转(见 nextHiddenResumeDelay)。 */
    hiddenResumeBaseMs: 1000,       // 重试间隔基准
    hiddenResumeMaxMs: 15000,       // 一直没进展时的退避上限
    hiddenResumeBackoff: 2,         // 无进展时的退避倍数(翻倍:尽快退到上限,别白烧 CPU)
    hiddenResumeLogEvery: 10,       // 每重试多少次记一条日志(防刷屏)
    hiddenNotifyAfterMs: 60000,     // 后台暂停持续多久后发系统通知
    hiddenNotifyEveryMs: 15 * 60 * 1000,  // 通知最短间隔
    hiddenNotifyMax: 3,             // 最多提醒几次(之后不再打扰)

    /* ---- 检测"页面被浏览器冻结"(v2.10)----
     * 真机日志(2026-09)里出现过 10.5 分钟的完全空白:没有 pause、没有恢复、
     * 连看门狗的心跳都停了(诊断串显示"心跳=633s前",633 秒正好等于那段空白)。
     * 那是 Chrome 的后台节能:标签页隐藏超过约 5 分钟且"不发声"就被**冻结**,
     * 冻结期间定时器与事件全部暂停、视频也不再解码 ——
     * 也就是说**那段时间任何重试都不可能生效**,而用户只看到"白等了十分钟"。
     * 阈值取 2 分钟:后台定时器节流最坏也就 1 分钟一次,远超它才是真的被冻住。 */
    freezeDetectMs: 120000,

    /* ---- 倍速策略 ---- */
    // 允许的最高倍速。真机实测超星上限为 2;内核只会从真实档位里取值,
    // 因此这个值只是"天花板",不会凭空造出播放器不支持的档位。
    rateCeiling: 2.0,
    panelId: '__dsh_autoplay_panel__',
  };

  /* ==================== 状态 ==================== */
  const S = {
    state: 'INIT',
    video: null,
    appliedRate: null,
    targetRate: CONFIG.targetRate,
    advances: 0,
    stalls: 0,
    resumeAttempts: 0,      // 意外暂停恢复计数(M2 用来判断站点是否失焦暂停)
    advanceScheduled: false,// 一次性闸门:一次播放周期只安排一次推进
    advanceDone: false,     // 一次性的终止标记:防止无限重试刷屏
    lastTime: 0,
    lastTick: 0,
    duration: NaN,
    guardTimer: null,
    playlistPollTimer: null, // 联播观察期的短轮询(只持续到 ended 后的观察窗口结束)
    endedSnapshot: null,    // ended 时保存的视频快照;同元素换源后仍可比较
    playlistButtonTries: 0, // 当前 ended 周期已点过几次播放器内"下一集"控件
    watchdog: null,
    panelBeat: null,        // 面板心跳定时器(与视频无关,保证面板不会永久消失)
    continueBeat: null,     // 推进检查定时器(500ms,尽快响应切到非视频节点)
    lastVideoSeenAt: 0,     // 最近一次见到视频的时间(给"视频还在加载"留余地)
    whyNoContinueLogged: false, // "为什么没继续推进"是否已记录过(防刷屏)

    /* ---- v2.3 观察期与"不误跳"相关状态 ---- */
    nodeStartedAt: 0,       // 当前学习节点的计时起点(见 nodeAgeMs)
    nodeHref: '',           // 上一次见到的 URL(用变化来识别"站内换了节点")
    graceLogged: false,     // 观察期原因是否已记过一次(防刷屏)
    subtreeVideoAt: 0,      // 子树视频扫描缓存的时间戳
    subtreeVideoOk: false,  // 子树视频扫描缓存的结果
    skipTimer: null,        // 已排定但尚未执行的"跳过非视频节点"定时器(必须可撤销!)
    advanceRetries: 0,      // "找不到下一节按钮"已重试几次(v2.5,见 advanceRetryMs)
    advanceTimer: null,     // 重试用的定时器(必须在停用/绑定新视频时撤销)

    /* ---- v2.4 静音选择 ----
     * null 是一个**有意义**的取值,表示"用户从未选过"。
     * 三态而非布尔,是为了守住一条纪律:**没被要求的事,一行都不改**。
     * 详见 applyMute 的说明(那个注释解释了为什么不能用"默认不静音"当缺省)。 */
    muteChoice: null,       // null = 跟随播放器(不干预) | true = 静音 | false = 不静音
    appliedMute: null,      // 最近一次确认生效的静音状态(用于"只在变化时记一次日志")
    muteDriftLogged: false, // "静音被改回去了"是否已记录(防每秒刷屏)
    logs: [],
    startedAt: Date.now(),
    frameTag: '',           // 日志用的 frame 短标识(区分多 frame 来源)
    boundCount: 0,          // 绑定次数:用于确认"同一元素只绑一次"的闸门生效
    startAttempts: 0,       // 确保起播的尝试次数
    playingLogged: false,   // "视频已开始播放"是否已记录(每次绑定重置)
    noSourceTicks: 0,       // 连续观察到"无源视频"的秒数
    waiter: null,           // 等待视频出现的 { mo, iv },便于 stop() 彻底清理
    intentListenersInstalled: false,  // 用户意图监听是否已装(一个 frame 只装一次,永不复位)
    boundToVideo: null,     // 当前挂过监听的那个元素(stop() 解绑后置空)
    watchdogVideo: null,    // 看门狗当前看守的元素(用于判断是否需要重启)
    userRate: null,         // 用户在面板下拉框里显式选择的倍速(null = 用默认上限)
    rateSelectSig: '',      // 下拉框内容的签名,避免每帧重建打断用户操作

    /* ---- 用户暂停(v2.6:从"让路 5 秒"改成"一直让路")----
     * userPausedAt   —— 最近一次"用户在视频正在播放时点了页面"的时刻。
     *                   它只用于**归因**:判断紧接着到来的 pause 事件是不是用户干的。
     * userPausedHold —— 归因成功的持久标记:**只要它为 true,程序绝不自动恢复播放**。
     *
     * 为什么要分两个:v2.5 及以前只有一个 5 秒过期的标记,于是:
     *   - 日志写着"不再自动恢复",而看门狗每秒调用的 ensureStarted() 压根不看它
     *     → 用户手动暂停后 1 秒就被抢回去(真机日志实锤);
     *   - 就算补上看门狗,5 秒后照样恢复 —— 与用户"我自己暂停不了视频"的诉求不符。
     * 现在:归因窗口仍是短的(避免误判),但**决定是持久的**,
     * 直到用户自己让视频重新播起来(playing 事件)才解除。 */
    userPausedAt: 0,
    userPausedHold: false,
    pausedHoldLogged: false,

    /* ---- 后台标签页相关(v2.7 起)---- */
    hiddenPaused: false,             // 是否正处于"页面隐藏导致的暂停"
    visibilityListenerInstalled: false,  // 可见性监听是否已装(一个 frame 只装一次)
    /* ---- 后台自动重试(v2.8)---- */
    hiddenFirstAt: 0,                // 本段"后台暂停"从何时开始(用于计时发通知)
    hiddenTries: 0,                  // 本段里重试了多少次
    hiddenLastTryAt: 0,              // 上次重试的时刻(用于限流)
    hiddenDelay: 0,                  // 当前重试间隔(自适应退避后)
    hiddenLastProgress: 0,           // 上次重试时视频进度(用于判断这次重试有没有用)
    hiddenNotifiedAt: 0,             // 上次发通知的时刻
    hiddenNotifyCount: 0,            // 已发通知次数
    webLockHeld: false,              // 是否持有 Web Lock(降低后台定时器节流)
    webLockRelease: null,            // 释放 Web Lock 用
    lastWatchAt: 0,                  // 看门狗上一次执行时刻(用于检测"页面被冻结")
    freezeLoggedAt: 0,               // 上次报告"被冻结"的时刻(防重复)
    blockedByTask: false,   // 是否因"本节有未完成任务"而暂停(面板据此显示说明)
    blockedKind: 'video',   // 'video' = 视频看完但有练习;'nonvideo' = 本节点本身不是视频
    confirmHandled: false,  // 本次推进是否已处理过任务点确认弹窗(防重复处理)

    /* ---- 界面外观偏好(全部持久化)---- */
    panelView: 'collapsed', // 'collapsed' | 'expanded'。默认收起为矩形横条:不挡视线
    panelSize: 'm',         // 's' | 'm' | 'l'
    panelAlpha: 0.94,       // 面板不透明度 0.3 ~ 1
    logOpen: false,         // 日志区是否展开(默认收起)
    detailOpen: false,      // 详情区(调试信息)是否展开(默认收起)
    userRateLoaded: false,  // 用户倍速是否已从存储读出
    skips: 0,               // 已跳过的"已看完"节点数
    consecutiveSkips: 0,    // 连续跳过计数(成功播放即清零,用于熔断)
    /* ===== 只有一个开关,状态永远被记住 =====
     * 设计定稿(按用户明确要求):
     *   - 全程序**只有一个开关**,不额外提供"是否记住"之类的第二选项;
     *   - 开启 → 程序持续运行;翻到下一个视频、刷新页面都**保持开启**;
     *   - 关闭 → 程序停止;同样**保持关闭**,直到用户再次手动开启;
     *   - 首次安装默认关闭,避免"一装上就自动接管"。
     * 换句话说:开关就是唯一的真值来源(enabled 字段),持久化是它的一部分,
     * 而不是一个需要用户额外理解的概念。 */
    enabled: false,         // 开关状态。持久化,跨页面/跨刷新/跨切集都保持
    panelPos: null,         // 面板位置 {left, top},持久化保存
    enabledLoaded: false,   // 开关是否已从存储读出(未读出前不启动,避免"先跑了再被关掉")

    /* skipVerified=true:精确匹配键已实测确定
     * (上层学生页 URL 的 chapterId ↔ 章节行 id="cur<chapterId>" 完全对应)。
     * 匹配失败时 findCurrentRow() 返回 null → 判定为"未完成" → 正常播放,
     * 属于"失败即不动作"的安全退化。 */
    skipVerified: true,
    skipBlockedNotified: false,
    lastCompletionCheck: null,   // 最近一次完成判定的依据(排障用)
  };

  const isPlayerFrame = PLAYER_FRAME_RE.test(location.href);
  const ignoredHere = (() => {
    try { return IGNORED_FRAME_IDS.has(window.frameElement?.id || ''); } catch { return false; }
  })();

  /* ==================== 谁来创建面板 ====================
   * 教训:曾经用"向上查祖先是否同为播放器 URL"来判断嵌套,结果判反了 ——
   * 真机里播放器自身所在的祖先链中也有同 URL 的 about:blank 层,
   * 于是**真正的播放器**被误判为嵌套层、不再建面板,反而留下一个没有功能的空壳。
   *
   * 正确判据:**这个 frame 里到底有没有可播的视频**。
   *   - about:blank 之类空壳:没有 <video> → 不建面板
   *   - 真正的播放器:有 <video> → 建面板并接管
   * 这样既不依赖 URL 层级猜测,也不会因为多一层嵌套而失效。
   */
  function hasPlayableVideoNow() {
    try {
      for (const sel of [SEL.video, ...SEL.videoFallbacks]) {
        if (document.querySelector(sel)) {
          S.lastVideoSeenAt = Date.now();   // 记录"刚见过视频",供非视频判定留余地
          return true;
        }
      }
    } catch { /* ignore */ }
    return false;
  }

  /** 同文档内防重:面板锚点已存在就不再创建(多入口调用也不会长出两个)。 */
  function panelExistsInDoc() {
    try { return !!document.getElementById(CONFIG.panelId); } catch { return false; }
  }

  /** 检查整棵子树里(含自身)是否存在"播放器形态"的 frame。
   *  返回诊断信息而不只是结果 —— 判断错误时需要知道"到底看到了什么"。 */
  function scanFramesForVideo() {
    const seen = new Set();
    let visited = 0;
    let best = null;          // 命中"有视频"的 frame
    let urlMatch = null;      // 仅 URL 命中播放器模块的 frame
    let playerUrlFrameCount = 0;

    const walk = (w, depth, label) => {
      if (!w || depth > 5 || visited > 40 || seen.has(w)) return;
      seen.add(w); visited++;
      let href = '';
      try { href = w.location.href; } catch { href = '(跨域)'; }
      let hasVid = 0;
      try { hasVid = w.document ? w.document.querySelectorAll('video').length : 0; } catch { hasVid = -1; }
      const urlHit = PLAYER_FRAME_RE.test(href);
      if (urlHit) playerUrlFrameCount++;
      if (!best && hasVid > 0) best = { frame: w, href, hasVid, depth, label };
      if (!urlMatch && urlHit) urlMatch = { frame: w, href, hasVid, depth, label };
      let subs = [];
      try { subs = Array.from(w.frames || []); } catch { subs = []; }
      subs.forEach((s, i) => walk(s, depth + 1, label + '/' + i));
    };
    walk(window, 0, 'self');

    return { best, urlMatch, playerUrlFrameCount, visited };
  }

  /* ==================== "此刻到底有没有视频"的统一判据 ====================
   * 下面这几个函数是修复"每节都跳过"事故的核心。
   * 关键在于:**从"打算跳过"到"真的点击"之间,必须存在否决机会**。
   * v2.2 的致命缺陷正是全程没有任何否决点 —— 判定一次就一路点到底。 */

  /** 本 frame 所在"学习节点"的存活时间(毫秒)。
   *
   *  切换节点时站点会重新加载 frame,content script 随之重新注入,
   *  因此它通常就等于 frame 存活时间;但站内也存在"只换模块不改 URL"的情况,
   *  所以这里额外监视 URL 变化并重置计时。观察期的计时基准就是它。 */
  function nodeAgeMs() {
    let href = '';
    try { href = location.href; } catch { href = ''; }

    /* 首次调用:建立基准。
     * 用它自己的空值判断"是否已初始化",而**不**依赖 S.nodeStartedAt 是否为真 ——
     * 否则一旦计时基准取到 0(理论上不会,但依赖"时间戳永不为 0"是脆弱的),
     * 每次调用都会重新初始化,于是"站内换了节点"永远检测不到。 */
    if (S.nodeHref === '') {
      S.nodeHref = href;
      if (!S.nodeStartedAt) S.nodeStartedAt = S.startedAt || Date.now();
      return Date.now() - (S.nodeStartedAt || Date.now());
    }

    if (href && href !== S.nodeHref) {
      S.nodeHref = href;
      S.nodeStartedAt = Date.now();
      S.graceLogged = false;          // 新节点:观察期日志允许再记一次
    }
    /* 兜底同理:算不出基准时返回 0(即"刚进入观察期")。
     * 方向是安全的 —— 宁可多等,不可误跳。 */
    return Date.now() - (S.nodeStartedAt || Date.now());
  }

  /** 后代子树里是否有视频(带 1 秒缓存,避免每 500ms 全树扫描)。
   *
   *  为什么必须扫子树:切节点时**同一个节点会有 5 个 frame 各自判定**,
   *  而真正装着 <video> 的往往只有一个 —— 其它 frame 必须能"看见"它,
   *  否则每个 frame 都会去点一次"下一节",同一个节点被连点 5 次。 */
  function subtreeHasVideo() {
    const now = Date.now();
    if (now - S.subtreeVideoAt < 1000) return S.subtreeVideoOk;
    S.subtreeVideoAt = now;
    try { S.subtreeVideoOk = !!scanFramesForVideo().best; } catch { S.subtreeVideoOk = false; }
    return S.subtreeVideoOk;
  }

  /** 写下"本标签页此刻有视频"的心跳(sessionStorage,同一标签页所有 frame 共享)。
   *
   *  存在的理由:播放器 frame 里那几层 about:blank 子 frame**看不到** <video>
   *  —— 视频在它们的**父** frame 里,子树扫描也扫不到,
   *  于是它们照样会认为"本节点不是视频"并去点下一节(真机日志里 5 个 frame 各跳一次)。
   *  让"看得见视频的那个 frame"留下记录,其它 frame 读到就知道不该跳。
   *
   *  v2.7 起**同时记下节点键**:判据从"心跳够不够新"改成"同一节点上出现过视频",
   *  因为前者在后台标签页会被定时器节流彻底击穿(见 VIDEO_BEAT_TTL_MS 的说明)。 */
  function noteVideoBeat(why) {
    try {
      window.top.sessionStorage.setItem(VIDEO_BEAT_KEY, JSON.stringify({
        at: Date.now(),
        node: currentNodeKey(),          // ★ 判据的主角
        why: why || '',
        href: location.href.slice(-60),
      }));
    } catch { /* 忽略 */ }
  }

  /** 读心跳记录。返回对象(没有则 null)。 */
  function readVideoBeat() {
    try {
      const raw = window.top.sessionStorage.getItem(VIDEO_BEAT_KEY);
      if (!raw) return null;
      const o = JSON.parse(raw);
      return (o && o.at) ? o : null;
    } catch { return null; }
  }

  /** 心跳的**时间戳**(0 = 无)。仅用于诊断显示。 */
  function readVideoBeatAt() {
    const b = readVideoBeat();
    return b ? Number(b.at) || 0 : 0;
  }

  /** 本节点上是否出现过视频 —— 三道闸门里的关键一票(v2.7 改判据)。
   *
   *  两种成立方式:
   *    ① 心跳很新(<2.5s):刚有 frame 看到过视频。节点切换的空档靠它兜住。
   *    ② 心跳记的**节点键与当前节点一致**,且没超过 5 分钟兜底:
   *       这是抗节流的那一条 —— 后台标签页里心跳每分钟才刷一次,
   *       但仍然能证明"这一节是有视频的",于是不会被误判成文档节点。
   *
   *  注意 ② **不能**跨节点生效:上一条视频留下的记录不该拦住新节点,
   *  否则换到文档节点后会永远跳不过去。 */
  function videoSeenOnThisNode() {
    const b = readVideoBeat();
    if (!b) return false;
    const age = Date.now() - (Number(b.at) || 0);
    if (age < VIDEO_BEAT_STALE_MS) return true;                    // ① 刚有人看到
    if (age >= VIDEO_BEAT_TTL_MS) return false;                    // 太久远,兜底放弃
    let key = '';
    try { key = currentNodeKey(); } catch { key = ''; }
    return !!(b.node && key && b.node === key);                    // ② 同一节点上确实有视频
  }

  /** 此刻"有没有视频"——任一来源成立即算有(全局视角)。 */
  function videoPresentNow() {
    try { if (hasPlayableVideoNow()) return true; } catch { /* 忽略 */ }
    try { if (subtreeHasVideo()) return true; } catch { /* 忽略 */ }
    if (videoSeenOnThisNode()) return true;
    return false;
  }

  /** 是否**允许**断定"这个学习节点不是视频节点"。三个条件全满足才允许。
   *  这是所有"跳过非视频节点"路径的唯一入口判据,不许绕过。 */
  function canConcludeNonVideo() {
    if (isPlayerFrame) return false;                     // ① 本 frame 就是播放器模块
    if (videoPresentNow()) return false;                 // ② 任何一处看到视频
    if (nodeAgeMs() < NONVIDEO_GRACE_MS) return false;   // ③ 观察期还没过
    return true;
  }

  /** 一句话说清"此刻的视频证据",日志与排障都用它。
   *  v2.7 起心跳那一项会写明**是否计入判据** —— 后台节流时它会显示"同节点,计入",
   *  一眼就能区分"没有视频"和"有视频但心跳过期了"。
   *
   *  v2.10 修掉一处自相矛盾的写法:原来是
   *  `心跳=633s前(同节点,计入,不计入)` —— 一句里同时说"计入"和"不计入",
   *  排障时只会让人更困惑。现在把**节点判断**和**最终结论**分开说清楚。 */
  function videoDiagText() {
    const b = readVideoBeat();
    let beatText = '无';
    if (b) {
      const ageS = Math.round((Date.now() - (Number(b.at) || 0)) / 1000);
      let key = '';
      try { key = currentNodeKey(); } catch { key = ''; }
      const sameNode = !!(b.node && key && b.node === key);
      const counted = videoSeenOnThisNode();
      const whys = counted
        ? (ageS * 1000 < VIDEO_BEAT_STALE_MS ? '刚刚有人看到视频' : '同一节点上出现过视频')
        : (sameNode ? `同一节点但已超过 ${Math.round(VIDEO_BEAT_TTL_MS / 60000)} 分钟兜底`
                    : '记录的是别的节点');
      beatText = `${ageS}s前 → ${counted ? '计入判据' : '不计入'}(${whys})`;
    }
    return `本frame有视频=${hasPlayableVideoNow()} 子树有视频=${subtreeHasVideo()} ` +
           `心跳=${beatText} ` +
           `节点存活=${Math.round(nodeAgeMs())}ms 本frame是播放器模块=${isPlayerFrame}`;
  }

  /** 观察期未过时打印一次原因(只为排障,不刷屏)。 */
  function logGraceWaitOnce() {
    if (S.graceLogged) return;
    S.graceLogged = true;
    log(`观察期:本节点暂未看到视频,先等满 ${NONVIDEO_GRACE_MS}ms 再判定(不急于跳过)`);
    log(`  依据:${videoDiagText()}`);
    if (isPlayerFrame) log('  本 frame 就是播放器模块 → 只可能"视频还没插进 DOM",永不按非视频处理');
  }

  /* ---------- 当前节点标识 & "同一节点只跳一次"的跨 frame 锁 ----------
   * v2.2 用**本 frame 自己的 URL** 当节点指纹,结果形同虚设:
   * 外层学生页 URL 带 chapterId,而内层播放器/文档 frame 不带
   * (它们带的是 knowledgeid 或根本没有),于是同一节点在 5 个 frame 里
   * 算出 5 个不同指纹,谁都拦不住谁,跳过计数被瞬间放大(真机日志 21→22→23→25→26)。
   *
   * 现在改为**沿祖先链找 chapterId** —— 同一个节点,所有 frame 都能算出同一个 key。 */
  function currentNodeKey() {
    const pick = (u) => {
      try {
        const m = /[?&](chapterId|knowledgeid|objectid)=([^&#]+)/.exec(u);
        return m ? m[2] : '';
      } catch { return ''; }
    };
    let w = window;
    for (let i = 0; i < 6; i++) {
      let href = '';
      try { href = w.location.href; } catch { href = ''; }
      const k = href ? pick(href) : '';
      if (k) return k;
      try { if (!w.parent || w.parent === w) break; w = w.parent; } catch { break; }
    }
    try { return location.href; } catch { return '(未知节点)'; }
  }

  function readSkipLock() {
    try {
      const raw = window.top.sessionStorage.getItem(SKIP_LOCK_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch { return null; }
  }

  function writeSkipLock(key) {
    try {
      window.top.sessionStorage.setItem(SKIP_LOCK_KEY, JSON.stringify({ key, at: Date.now() }));
    } catch { /* 忽略 */ }
  }

  function releaseSkipLock() {
    try { window.top.sessionStorage.removeItem(SKIP_LOCK_KEY); } catch { /* 忽略 */ }
  }

  /** 撤销"即将点下一节"的待执行动作。
   *
   *  **这正是本次事故的直接修复点**:v2.2 排好 800ms 后的点击后,
   *  视频在 200ms 时就出现了,却没有一行代码去撤销那个定时器。
   *  现在只要绑上视频,就立刻把它取消。 */
  function cancelPendingSkip(reason) {
    if (!S.skipTimer) return;
    clearTimeout(S.skipTimer);
    S.skipTimer = null;
    releaseSkipLock();
    clearAdvance();
    log(`已取消原定的"跳过非视频节点":${reason}`);
  }

  /* ==================== 面板所有权选举 ====================
   * 为什么不用"看 URL/找视频来决定谁显示"这套判断:
   *   曾用 `findPlayerLikeFrame()` 判断"子树里有没有播放器"来决定顶层 frame
   *   是否接管面板,结果出现 `mayShowPanel=false` —— 播放器 frame 被卸载后,
   *   顶层 frame 也拒绝建面板,面板彻底消失,用户连开关都点不到。
   *
   * 现在的机制简单可靠得多:**谁有视频,谁拥有面板**。
   *   1. 本 frame 有 <video> → 置为拥有者(带时间戳);
   *   2. 本 frame 没视频   → 若当前无拥有者、或拥有者心跳已过期(3 秒),
   *                          则自己接管并刷新心跳;
   *   3. 拥有者每 1.5 秒刷新心跳,失联即自动让位。
   *
   * 好处:播放器 frame 被卸载时**不会主动释放所有权**,但它的心跳会停 ——
   * 3 秒后顶层 frame 自动接管,面板因此不会消失。
   * 这个方案不依赖任何 URL 层级推断,也不会出现"两个 frame 都显示"或"都不显示"。
   */
  const OWNER_KEY = '__dsh_panel_owner__';
  /* 心跳有效期。实测数据说明这个值必须短:
   * 播放器 frame 点完"下一节"后被卸载,它留下的心跳还有 3 秒有效期,
   * 而新 frame 在这期间都认为自己不该显示面板 —— 面板因此空窗,
   * 用户看到的就是"程序关闭了"。缩短到 1.2 秒,并配合 1 秒的心跳周期,
   * 让接管在 1~2 秒内完成。 */
  const OWNER_TTL = 1200;

  /** 读当前拥有者。`allowStale` 用于让接管方也能看到过期记录(仅用于日志)。 */
  function readOwner(allowStale) {
    try {
      const raw = window.top.sessionStorage.getItem(OWNER_KEY);
      if (!raw) return null;
      const o = JSON.parse(raw);
      if (allowStale) return o;
      return (Date.now() - (o.at || 0) < OWNER_TTL) ? o : null;
    } catch { return null; }
  }

  function claimPanel() {
    try {
      window.top.sessionStorage.setItem(OWNER_KEY, JSON.stringify({
        id: S.frameTag || 'frame', at: Date.now(), href: location.href,
      }));
    } catch { /* 忽略 */ }
  }

  function releasePanel() {
    try {
      const raw = window.top.sessionStorage.getItem(OWNER_KEY);
      if (!raw) return;
      const o = JSON.parse(raw);
      if (o.id === (S.frameTag || 'frame')) window.top.sessionStorage.removeItem(OWNER_KEY);
    } catch { /* 忽略 */ }
  }

  /** 本 frame 此刻是否有资格显示面板。
   *
   *  有视频的 frame 直接显示;没有视频的,只有在"当前无活跃拥有者"时才接管。
   *  注意"活跃"的判定用 OWNER_TTL(1.2 秒)—— 拥有者被卸载后心跳停止,
   *  1.2 秒后任何 frame 都能接管,面板因此不会长时间空窗。 */
  function mayShowPanel() {
    if (ignoredHere) return false;
    if (isPlayerFrame || hasPlayableVideoNow()) return true;
    return !readOwner();
  }

  /* ==================== 面板心跳(常驻)====================
   * 真实故障:播放器 frame 写下所有权后被站点卸载,心跳随之停止;
   * 而顶层 frame **只在启动时判断一次**"要不要显示面板",时机错过就再也不接管 ——
   * 结果是**面板永久消失**,用户连开关都找不到(实测反馈:以为功能被删了)。
   *
   * 因此需要两个**与视频无关的常驻循环**:
   *   ① 面板心跳(1000ms):确认自己该不该拥有面板,该拥有就立刻建出来;
   *   ② 推进检查(500ms):判断"当前没有视频的节点是否应当跳过"。
   *
   * 两者周期不同是刻意的:面板刷新没必要太频繁(它只是显示),
   * 而"跳过非视频节点"是**影响流程连贯性的动作**,必须尽快响应 ——
   * 早期把它挂在 1 秒周期的心跳里,叠加各项守卫后会出现好几秒空窗,
   * 用户看到的就是"点完下一节,程序像关了"。
   */
  function startPanelHeartbeat() {
    clearInterval(S.panelBeat);
    clearInterval(S.continueBeat);

    // ① 面板:1 秒一次
    S.panelBeat = setInterval(() => {
      try {
        if (panelEl) { claimPanel(); renderPanel(); }
        else if (mayShowPanel()) { claimPanel(); renderPanel(); }
      } catch { /* 绝不能抛异常把循环打断 */ }
    }, 1000);

    // ② 推进检查:500ms 一次,尽快响应"切到非视频节点"
    S.continueBeat = setInterval(() => {
      try { maybeContinueWithoutVideo(); } catch { /* 同上 */ }
    }, 500);

    // 立即各执行一次,避免最长一个周期(1 秒)的空白
    try {
      if (mayShowPanel()) { claimPanel(); renderPanel(); }
      maybeContinueWithoutVideo();
    } catch { /* 忽略 */ }

    /* 页面可见性监听也在这里装 —— 这是每个 frame **一定会跑**的启动路径,
     * 且装了就不必再装(函数内部有幂等闸门)。
     * 教训:上一版把它写成了"只定义、没调用"的函数 —— 可见性变化时什么都不发生,
     * 而结构测试当时只检查"函数存在",检查不到"有没有接线"。
     * 现在测试里加了"必须被调用"这一条(见第 25 节)。 */
    attachVisibilityListener();
  }

  /**
   * 在没有视频的节点上判断"是否应当继续往下走"。
   *
   * 执行顺序(顺序本身就是设计,不可调换):
   *   1. 开关必须开启(关闭时一个字都不做);
   *   2. 熔断后不再推进;
   *   3. **本 frame 有视频 → 立刻返回**(走正常视频流程,并留下心跳告知其它 frame);
   *   4. **过不了三道闸门 → 只记录一次原因,然后安静等待**(见 canConcludeNonVideo);
   *   5. 到第 5 步才敢下结论"这不是视频节点",按用户要求一律跳过。
   *
   * 三道闸门(详见文件顶部说明)是 v2.3 加上的,专门修掉
   * "注入瞬间就把视频节点判成非视频节点 → 全覆盖连跳"的事故。
   * 其中第 3、4 步的先后顺序尤其关键:**先看有没有视频,再谈要不要跳过**。 */
  function maybeContinueWithoutVideo() {
    if (!S.enabled) return;
    if (S.state === 'BLOCKED') return;            // 已熔断/被拦,不再自动推进

    // 有视频 → 走正常视频流程,顺手留下心跳让别的 frame 知道"这里不用跳"
    if (hasPlayableVideoNow()) { noteVideoBeat('本frame有视频'); return; }

    /* ===== 第 1、2 道闸门(见文件顶部的三闸门说明)=====
     * 只要"现在还**不能断定**本节点没有视频",就一个字都不做,安静等待。
     * v2.2 在这里直接往下走 —— 注入瞬间(视频还没插进 DOM)就判了跳过,事故根源。 */
    if (!canConcludeNonVideo()) { logGraceWaitOnce(); return; }

    /* ===== 为什么不在这里检查"面板所有权" =====
     * 曾经写着 `if (!mayShowPanel()) return;`,意图是"只由面板拥有者推进,
     * 避免多个 frame 抢跳"。但它带来致命延迟:播放器 frame 被卸载后,
     * 它留下的心跳还有 1.2 秒有效期 —— 新 frame 启动那一刻必然读到
     * "心跳还新鲜",于是直接返回;下次机会要等一个心跳周期(1 秒)之后,
     * 再叠加宽限期,于是"点击下一节 → 真正跳过"之间出现好几秒空窗。
     *
     * 改用"同一节点只跳一次"的跨 frame 锁(见 skipNonVideoNode)来防抢跳,
     * 它按**节点**去重,不会因为 frame 先后启动而白白等待。 */
    if (S.advanceDone && !readAdvance()) return;

    const adv = readAdvance();

    let cur = null;
    try { cur = isCurrentLessonCompleted(); } catch { cur = null; }
    const markedDone = !!(cur && cur.done);

    /* ===== 到这里才敢下结论:这不是视频节点 =====
     * 依据:观察期已满 + 本 frame 没有视频 + 后代子树没有视频 + 全标签页没有新鲜视频心跳。
     * 按用户明确要求:**一律跳过**,不管它有没有待完成任务点。
     *
     * 演进过程(每一步都是被实测推着走的):
     *   ① 最初:把"有未完成任务"一律解释为"未学完,应当正常播放"。
     *      那个解释**只在有视频时成立** —— 非视频节点上程序既不会滑动阅读、
     *      也不会答题,于是"等视频"永远等不到,彻底卡死。
     *   ② 然后改成:非视频 + 有任务 → 停下并告知用户。
     *      这解决了死锁,但不符合用户需求 —— 用户要的是**直接跳过继续走**。
     *   ③ 现在:非视频节点一律跳过,不管有没有任务点;同时用三道闸门
     *      保证"有视频的节点绝不会被误判成非视频"(v2.3 修复的事故)。
     *
     * 合规边界(重要):**跳过 ≠ 代做**。
     *   跳过只是"这一节不学,去下一节",与你手动点"下一节"完全等价 ——
     *   课程记录里该节仍然是未完成,没有任何数据被伪造。
     *   程序**不会**替你答题、不会替你滑动阅读、不会调用任何提交接口。
     *   代价是:被跳过的小节会留成"未完成",整门课进度到不了 100% ——
     *   这一点必须让用户知道,因此下面会记录跳过清单。 */
    S.whyNoContinueLogged = false;
    if (!markedDone) noteSkippedUnfinished(cur, adv);

    /* 记账放在这里(自带按 id 去重)。
     * 判定日志**不在这里** —— v2.9 把它挪进了 skipNonVideoNode() 的"动作侧",
     * 理由见那段注释:页面上有 6 个 blank frame,每个都判定一次,
     * 若各自打印三行,一个节点就是 18 行噪音,而真正动手的只有 1 个。 */
    if (!markedDone) noteSkippedUnfinished(cur, adv);
    clearAdvance();
    skipNonVideoNode();
  }


  /* frame 短标识:用于日志区分来源。
   * 取 URL 末段 + 是否含视频,例如 "video" / "video+vid" / "cards" / "blank"。 */
  function makeFrameTag() {
    try {
      const href = location.href;
      if (/^about:blank/.test(href)) return hasPlayableVideoNow() ? 'blank+vid' : 'blank';
      const m = /\/ananas\/modules\/video/.test(href) ? 'video'
        : /knowledge\/cards/.test(href) ? 'cards'
        : /studentstudy/.test(href) ? 'student'
        : (href.split('/').filter(Boolean).pop() || 'frame').slice(0, 10);
      return hasPlayableVideoNow() ? m + '+vid' : m;
    } catch { return 'unknown'; }
  }


  /* ==================== 日志与面板 ==================== */
  function log(msg) {
    safeLog(msg);
    try { renderPanel(); } catch { /* 渲染失败不能阻断日志 */ }
  }

  /** 只写日志,不触发渲染 —— 供渲染失败路径使用,避免递归。
   *
   *  时间戳里带一个 frame 短标识:扩展注入所有 frame,每个 frame 各记一份日志,
   *  面板显示的是当前 frame 的日志,但多份日志混在一起时看起来像"重复记录"。
   *  带上标识后,一眼就能看出"这几行其实来自不同的 frame",不必再猜。
   *
   *  **同时写入 localStorage 持久日志** ——
   *  真实困境:遇到非视频节点时面板可能整个消失(承载它的 frame 被卸载),
   *  用户根本无法从面板里读日志,"要日志"这个要求变得不可执行。
   *  因此把日志同时写到 localStorage(整个域名共享、跨页面保留、跨 frame 可见),
   *  用户可以在**任意时刻、任意超星页面**用一条命令取出完整历史。
   *  这是诊断"实例被销毁"类故障的唯一可靠办法。 */
  function safeLog(msg) {
    const t = ((Date.now() - S.startedAt) / 1000).toFixed(1);
    const tag = S.frameTag || '?';
    const line = `[${t}s|${tag}] ${msg}`;
    S.logs.push(line);
    if (S.logs.length > 60) S.logs.shift();
    persistLog(line);
  }

  /* ---------- 持久日志(跨 frame / 跨页面)---------- */
  const PLOG_KEY = '__dsh_log__';
  const PLOG_MAX = 240;

  function persistLog(line) {
    try {
      const raw = localStorage.getItem(PLOG_KEY);
      const arr = raw ? JSON.parse(raw) : [];
      arr.push({ t: Date.now(), line });
      const trimmed = arr.length > PLOG_MAX ? arr.slice(-PLOG_MAX) : arr;
      localStorage.setItem(PLOG_KEY, JSON.stringify(trimmed));
    } catch { /* 存储满或被禁用时忽略 —— 绝不能因为记日志而抛异常 */ }
  }

  /** 把持久日志导出成可读文本,供用户在任意页面取用。 */
  function dumpPersistedLog(limit) {
    try {
      const raw = localStorage.getItem(PLOG_KEY);
      if (!raw) return '(没有持久日志)';
      const arr = JSON.parse(raw);
      const n = limit && limit > 0 ? limit : arr.length;
      return arr.slice(-n).map((e) => {
        const d = new Date(e.t);
        const p = (x) => String(x).padStart(2, '0');
        return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())} ${e.line}`;
      }).join('\n');
    } catch { return '(读取持久日志失败)'; }
  }

  /* 暴露到页面全局 —— 用户无需打开面板,在任何超星页面的控制台执行
   *     __dshDump()
   * 即可拿到完整的跨 frame 日志历史。这正是排查"面板消失"类问题的关键。
   * 另提供清空命令,避免日志无限累积。 */
  try {
    window.__dshDump = (limit) => {
      const text = dumpPersistedLog(limit);
      console.log(text);
      return text;
    };
    window.__dshClearLog = () => {
      try { localStorage.removeItem(PLOG_KEY); } catch { /* 忽略 */ }
      return '持久日志已清空';
    };

    /* 状态快照:回答"此刻本 frame 看到什么、程序为什么不动"。
     * 面板消失时这是最直接的自查手段。 */
    window.__dshDiag = () => {
      const info = {
        版本: EXT_VERSION,
        本frame: location.href.slice(-60),
        本frame是否有视频: hasPlayableVideoNow(),
        开关: S.enabled,
        状态: S.state,
        最近见过视频: S.lastVideoSeenAt ? Math.round((Date.now() - S.lastVideoSeenAt) / 1000) + 's 前' : '从未',
        面板存在: !!panelEl,
        面板所有权: readOwner(),
        推进标记: readAdvance(),
        跳过计数: readSkipStat(),
        跳过上限: CONFIG.maxConsecutiveSkips,
        当前节点判定: (() => { try { return isCurrentLessonCompleted(); } catch (e) { return '(判定失败)'; } })(),
        /* ---- v2.3:排查"为什么跳/为什么不跳"最关键的四项 ---- */
        视频证据: videoDiagText(),
        允许判定为非视频节点: (() => { try { return canConcludeNonVideo(); } catch (e) { return '(判定失败)'; } })(),
        当前节点key: currentNodeKey(),
        观察期: NONVIDEO_GRACE_MS + 'ms',
      };
      const text = JSON.stringify(info, null, 2);
      console.log(text);
      return text;
    };
  } catch { /* 忽略 */ }

  let panelEl = null;
  let panelBody = null;

  /* ==================== 面板外观:形态 / 尺寸 / 不透明度 ====================
   * 全部走 CSS class 与自定义属性,不重建 DOM ——
   * 这样拖动位置、日志滚动位置、下拉框焦点都不会因为切换形态而丢失。
   *
   * 形态只有两种(按用户要求,取消过"迷你胶囊"形态):
   *   collapsed = 只显示标题栏的矩形横条(默认)
   *   expanded  = 完整矩形面板
   */
  const PANEL_VIEWS = ['collapsed', 'expanded'];

  function applyPanelView(view) {
    // 兼容旧存储:曾经存在 mini 形态,读到它就归一到 collapsed
    S.panelView = (view === 'expanded') ? 'expanded' : 'collapsed';
    if (panelEl) {
      const box = panelEl.shadowRoot && panelEl.shadowRoot.getElementById('box');
      if (box) box.classList.toggle('collapsed', S.panelView === 'collapsed');
      const vbtn = panelEl.shadowRoot && panelEl.shadowRoot.getElementById('view');
      if (vbtn) {
        const expanded = S.panelView === 'expanded';
        vbtn.textContent = expanded ? '−' : '+';
        vbtn.title = expanded ? '收起面板' : '展开面板查看详情';
      }
      applyPanelPos();          // 形态变了,尺寸变了,位置需要重新夹紧
      if (S.panelView === 'expanded') renderPanel();
    }
    saveViewSettings();
  }

  function setPanelView(view) {
    applyPanelView(view);
  }

  function applyPanelSize(size) {
    S.panelSize = ['s', 'm', 'l'].includes(size) ? size : 'm';
    if (panelEl) {
      const box = panelEl.shadowRoot && panelEl.shadowRoot.getElementById('box');
      if (box) {
        box.classList.toggle('size-s', S.panelSize === 's');
        box.classList.toggle('size-l', S.panelSize === 'l');
      }
      const sel = panelEl.shadowRoot && panelEl.shadowRoot.getElementById('size');
      if (sel) sel.value = S.panelSize;
    }
  }

  function applyAlpha(a) {
    const v = Math.min(1, Math.max(0.3, Number(a) || 0.94));
    S.panelAlpha = v;
    if (panelEl) {
      const box = panelEl.shadowRoot && panelEl.shadowRoot.getElementById('box');
      if (box) box.style.setProperty('--panel-alpha', String(v));
      const sl = panelEl.shadowRoot && panelEl.shadowRoot.getElementById('alpha');
      if (sl) sl.value = String(Math.round(v * 100));
    }
  }

  /** 保存外观偏好。 */
  function saveViewSettings() {
    try {
      if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
        chrome.storage.local.set({
          panelView: S.panelView,
          panelSize: S.panelSize,
          panelAlpha: S.panelAlpha,
          logOpen: S.logOpen,
          detailOpen: S.detailOpen,
        });
      }
    } catch { /* 忽略 */ }
  }

  /** 日志区 / 详情区的折叠开关(独立于形态,互不影响)。 */
  function toggleSection(which) {
    if (which === 'log') S.logOpen = !S.logOpen;
    if (which === 'detail') S.detailOpen = !S.detailOpen;
    saveViewSettings();
    renderPanel();
  }

  function ensurePanel() {
    // 是否建面板由 mayShowPanel() 判定:命中的是"有视频的 frame",不是 URL 层级
    if (!mayShowPanel()) return;
    if (panelEl) return;
    if (panelExistsInDoc()) return;    // 同文档防重(多入口调用也只会有一个)
    // body 尚未就绪时不建面板,改由 DOMContentLoaded 再试,避免"只建一次就放弃"
    if (!document.body) return;
    panelEl = document.createElement('div');
    panelEl.id = CONFIG.panelId;
    // 用 Shadow DOM 隔离样式,避免被站点 CSS 影响,也不污染站点样式
    const shadow = panelEl.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>
        /* 两种形态由 box 上的 .collapsed 控制(展开时无该 class):
         *   collapsed = 只显示标题栏的矩形横条
         *   展开      = 完整面板
         * 用 CSS 切换而不是重建 DOM,这样拖动位置、滚动位置、输入焦点都不会丢。 */
        .box {
          position: fixed; z-index: 2147483647;
          /* 响应式宽度:窄窗口自动收窄,不再横向溢出 */
          width: min(320px, calc(100vw - 16px));
          max-height: min(46vh, calc(100vh - 16px));
          overflow: hidden; box-sizing: border-box;
          background: rgba(20,22,26,var(--panel-alpha, .94));
          color: #e8eaed;
          font: 12px/1.5 "Segoe UI", "Microsoft YaHei", system-ui, sans-serif;
          border: 1px solid rgba(255,255,255,.10);
          border-radius: 10px;
          box-shadow: 0 8px 28px rgba(0,0,0,.55);
          backdrop-filter: blur(6px) saturate(120%);
          transition: width .15s ease, max-height .15s ease;
        }
        .box.size-s { width: min(268px, calc(100vw - 16px)); font-size: 11px; }
        .box.size-l { width: min(400px, calc(100vw - 16px)); font-size: 12.5px; }
        /* 收起态:矩形横条 —— 只放"挂着不管"时真正要看的东西。
         * v2.4 起横条里多了一个"是否静音"选择,因此宽度从 252px 提到 360px。
         *
         * 为什么不是"再挤一点就行":横条里是 **8 个元素 + 7 个 7px 间距**
         * (状态点 / 标题 / 版本号 / 状态 / 倍速 / 静音 / 开关 / 展开),
         * 而 .title 是 flex:1 + overflow:hidden —— 宽度不够时**标题会被裁掉**,
         * 也就是"自动播放 v2.4"里的版本号看不见了。
         * 版本号恰恰是判断"浏览器跑的是不是旧代码"的唯一凭据(踩过好几轮的坑),
         * 因此宁可把横条加宽,也不能让它被裁。
         * 仍用 min() 夹住,窄屏下不会超出视口。 */
        .box.collapsed { width: min(360px, calc(100vw - 16px)); }
        .box.collapsed .bd, .box.collapsed .foot { display: none; }
        .box.collapsed .hd { border-bottom: none; }

        .hd {
          display: flex; align-items: center; gap: 7px;
          padding: 8px 10px; background: rgba(255,255,255,.045);
          border-bottom: 1px solid rgba(255,255,255,.08);
          user-select: none; cursor: grab;
        }
        .hd.dragging { cursor: grabbing; }
        .ver { color: #6b7178; font-weight: 400; font-size: 10px; }

        /* 状态点:带轻微呼吸动画表示"正在运行" */
        .dot {
          width: 8px; height: 8px; border-radius: 50%;
          background: #6b7178; flex: none; transition: background .2s;
        }
        .dot.ok { background: #34c759; box-shadow: 0 0 7px rgba(52,199,89,.85); }
        .dot.warn { background: #ff9f0a; box-shadow: 0 0 7px rgba(255,159,10,.7); }
        .dot.err { background: #ff453a; box-shadow: 0 0 7px rgba(255,69,58,.7); }
        .dot.ok { animation: pulse 2.4s ease-in-out infinite; }
        @keyframes pulse { 0%,100% { opacity: 1 } 50% { opacity: .55 } }

        .title { flex: 1; font-weight: 600; white-space: nowrap; overflow: hidden; }
        .st { font-size: 11px; color: #9aa0a6; flex: none; }

        .btn {
          flex: none; padding: 3px 8px; border-radius: 6px;
          border: 1px solid rgba(255,255,255,.14); background: rgba(255,255,255,.07);
          color: #e8eaed; font: 11px/1.4 inherit; cursor: pointer; white-space: nowrap;
          transition: background .12s, border-color .12s;
        }
        .btn:hover { background: rgba(255,255,255,.14); }
        .btn.on { background: #1f6f3f; border-color: #2e9c5a; }
        .btn.off { background: #4a2a2a; border-color: #7a3b3b; }
        .btn.icon { padding: 3px 7px; font-size: 12px; }

        .rate {
          flex: none; padding: 3px 5px; border-radius: 6px;
          border: 1px solid rgba(255,255,255,.14); background: rgba(255,255,255,.07);
          color: #e8eaed; font: 11px/1.4 inherit; cursor: pointer;
        }
        .rate:hover { background: rgba(255,255,255,.14); }

        .bd { padding: 9px 10px; max-height: calc(min(46vh,100vh - 16px) - 74px); overflow: auto; }
        .row { display: flex; justify-content: space-between; gap: 8px; padding: 2px 0; }
        .k { color: #9aa0a6; flex: none; }
        .v { text-align: right; word-break: break-all; font-variant-numeric: tabular-nums; }
        /* 关键行加重,一眼能抓到重点 */
        .row.key .v { color: #fff; font-weight: 600; }

        .sec { margin-top: 8px; border-top: 1px solid rgba(255,255,255,.07); padding-top: 7px; }
        .sec-hd {
          display: flex; align-items: center; justify-content: space-between;
          cursor: pointer; color: #9aa0a6; font-size: 11px; user-select: none;
        }
        .sec-hd:hover { color: #cfd4da; }
        .sec-body { margin-top: 5px; }
        .hidden { display: none !important; }

        .log {
          color: #b6bcc4; white-space: pre-wrap; word-break: break-all;
          font: 11px/1.55 Consolas, "Cascadia Mono", monospace;
          max-height: 180px; overflow: auto;
        }

        .foot {
          display: flex; align-items: center; gap: 6px;
          padding: 7px 10px; border-top: 1px solid rgba(255,255,255,.08);
          background: rgba(255,255,255,.02);
        }
        .foot .spacer { flex: 1; }
        .slider { width: 62px; flex: none; }
        .footlabel { color: #9aa0a6; font-size: 10.5px; flex: none; }

        .taskbox {
          margin-top: 8px; padding: 9px; border-radius: 7px;
          background: rgba(255,159,10,.10); border: 1px solid rgba(255,159,10,.35);
        }
        .taskbox .t1 { color: #ff9f0a; font-weight: 600; margin-bottom: 4px; }
        .taskbox .t2 { color: #d8c9a8; font-size: 11px; }
        .taskbox .t3 { color: #8f8770; font-size: 11px; margin-top: 4px; }
      </style>
      <div class="box" id="box">
        <div class="hd" id="hd" title="按住拖动可移动面板">
          <span class="dot" id="dot"></span>
          <span class="title">自动播放 <span class="ver" id="ver"></span></span>
          <span class="st" id="st">…</span>
          <select class="rate" id="rate" title="选择倍速"></select>
          <!-- 静音选择:标签只用两个字,宽度可预期(emoji 宽度随字体变化,故不放)。
               完整解释放在 title 提示里,见 refreshMuteSelect()。 -->
          <select class="rate mute" id="mute" title="选择是否静音">
            <option value="auto">跟随</option>
            <option value="sound">有声</option>
            <option value="mute">静音</option>
          </select>
          <button class="btn" id="toggle" title="开启/关闭自动播放与跳过">—</button>
          <button class="btn icon" id="view" title="切换显示形态:展开 / 收起 / 迷你">▾</button>
        </div>
        <div class="bd" id="bd"></div>
        <div class="foot" id="foot">
          <span class="footlabel">不透明度</span>
          <input type="range" class="slider" id="alpha" min="30" max="100" step="5" value="94">
          <span class="spacer"></span>
          <select class="rate" id="size" title="面板尺寸">
            <option value="s">小</option>
            <option value="m">中</option>
            <option value="l">大</option>
          </select>
        </div>
      </div>`;
    panelBody = shadow.getElementById('bd');
    const box = shadow.getElementById('box');
    const hd = shadow.getElementById('hd');

    /* ---- 展开 / 收起(两态)----
     * 全部走 CSS class,不重建 DOM,所以拖动位置与日志滚动都不会丢。 */
    let dragMoved = false;
    const cycleView = () => setPanelView(S.panelView === 'expanded' ? 'collapsed' : 'expanded');
    shadow.getElementById('view').addEventListener('click', (e) => {
      e.stopPropagation();
      cycleView();
    });

    /* ---- 开关:一键停用/启用(这是用户最需要的控制权)---- */
    const toggleBtn = shadow.getElementById('toggle');
    toggleBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      setEnabled(!S.enabled);
    });

    /* ---- 倍速选择:用户自己挑档位 ---- */
    const rateSel = shadow.getElementById('rate');
    rateSel.addEventListener('change', (e) => {
      e.stopPropagation();
      setUserRate(Number(e.target.value));
    });
    rateSel.addEventListener('pointerdown', (e) => e.stopPropagation());

    /* ---- 静音选择:用户自己决定要不要静音 ----
     * 与倍速同源的设计:选择持久化、切集刷新都保持、写完即校验。
     * 差异在**默认值** —— 倍速默认就是 2x(程序本来就该做的事),
     * 而静音默认是"跟随"(程序一行都不碰),原因见 applyMute 上方那段说明。 */
    const muteSel = shadow.getElementById('mute');
    muteSel.addEventListener('change', (e) => {
      e.stopPropagation();
      setMuteChoice(e.target.value);
    });
    muteSel.addEventListener('pointerdown', (e) => e.stopPropagation());

    /* ---- 外观:不透明度与尺寸 ---- */
    const alpha = shadow.getElementById('alpha');
    alpha.addEventListener('input', (e) => {
      e.stopPropagation();
      applyAlpha(Number(e.target.value) / 100);
    });
    alpha.addEventListener('change', () => saveViewSettings());
    alpha.addEventListener('pointerdown', (e) => e.stopPropagation());

    const sizeSel = shadow.getElementById('size');
    sizeSel.addEventListener('change', (e) => {
      e.stopPropagation();
      setPanelSize(e.target.value);
    });
    sizeSel.addEventListener('pointerdown', (e) => e.stopPropagation());

    /* ---- 拖动:按住标题栏移动整个面板 ----
     * 用 pointer 事件而不是 mouse 事件,这样触摸板/触屏也能拖。
     * 位置用 left/top 绝对定位(而不是 right/bottom),拖动时计算更直观。 */
    let dragState = null;
    hd.addEventListener('pointerdown', (e) => {
      if (e.target.closest && e.target.closest('.btn')) return;   // 点按钮不算拖动
      const rect = box.getBoundingClientRect();
      dragState = {
        dx: e.clientX - rect.left,
        dy: e.clientY - rect.top,
        w: rect.width,
      };
      dragMoved = false;
      hd.classList.add('dragging');
      try { hd.setPointerCapture(e.pointerId); } catch { /* 忽略 */ }
      e.preventDefault();
    });

    hd.addEventListener('pointermove', (e) => {
      if (!dragState) return;
      dragMoved = true;
      // 夹在视口内,避免拖出屏幕后找不回来
      const maxX = Math.max(0, window.innerWidth - dragState.w);
      const maxY = Math.max(0, window.innerHeight - 30);
      const x = Math.min(Math.max(0, e.clientX - dragState.dx), maxX);
      const y = Math.min(Math.max(0, e.clientY - dragState.dy), maxY);
      box.style.left = x + 'px';
      box.style.top = y + 'px';
      box.style.right = 'auto';
      box.style.bottom = 'auto';
      S.panelPos = { left: Math.round(x), top: Math.round(y) };
    });

    const endDrag = (e) => {
      if (!dragState) return;
      dragState = null;
      hd.classList.remove('dragging');
      try { hd.releasePointerCapture(e.pointerId); } catch { /* 忽略 */ }
      // 拖动结束后持久化位置,刷新页面也保持
      if (dragMoved && S.panelPos) savePanelPos(S.panelPos);
    };
    hd.addEventListener('pointerup', endDrag);
    hd.addEventListener('pointercancel', endDrag);

    // 标题栏单击(没有发生拖动时)切换展开/收起 —— 保留原有习惯
    hd.addEventListener('click', () => {
      if (dragMoved) { dragMoved = false; return; }
      cycleView();
    });

    // 外观偏好先落到面板上,再决定是否重建内容
    applyAlpha(S.panelAlpha);
    applyPanelSize(S.panelSize);
    applyPanelView(S.panelView);

    document.body.appendChild(panelEl);
    applyPanelPos();
    renderToggle();

    // 版本号画在标题旁:一眼确认浏览器挂的是哪一版代码
    try {
      const ver = shadow.getElementById('ver');
      if (ver) ver.textContent = EXT_VERSION;
    } catch { /* 忽略 */ }
  }

  /** 应用面板位置。
   *
   *  两种策略:
   *   - 迷你形态:**永远吸附右下角**。它是"挂着不管"用的小胶囊,
   *     若还保留拖动位置,用户会经常找不到它;吸角最符合这个形态的用途。
   *   - 收起/展开:使用用户拖到的位置(持久化),并夹在视口内。
   *
   *  夹紧时必须按**当前实际宽度**算,否则迷你↔展开切换后右边缘会跑出屏幕
   *  (早期固定宽度 320px 时,窄窗口下就会出现横向溢出)。
   */
  function applyPanelPos() {
    if (!panelEl) return;
    const box = panelEl.shadowRoot.getElementById('box');
    if (!box) return;

    if (S.panelPos) {
      const w = box.offsetWidth || 320;
      const h = box.offsetHeight || 200;
      const maxX = Math.max(0, window.innerWidth - w - 4);
      const maxY = Math.max(0, window.innerHeight - h - 4);
      box.style.left = Math.min(Math.max(0, S.panelPos.left), maxX) + 'px';
      box.style.top = Math.min(Math.max(0, S.panelPos.top), maxY) + 'px';
      box.style.right = 'auto';
      box.style.bottom = 'auto';
    } else {
      box.style.left = 'auto';
      box.style.top = 'auto';
      box.style.right = '12px';
      box.style.bottom = '12px';
    }
  }

  /** 窗口尺寸变化时重新夹紧位置,避免面板被挤到屏幕外。 */
  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => { applyPanelPos(); }, 150);
  });

  /** 让开关按钮反映当前状态。
   *
   *  之前按钮只有"已停用/运行中"两态,而实际存在第三种情况:
   *  **已启用但程序停下**(BLOCKED / 跳过中 / 等视频超时)。
   *  这时按钮显示"运行中"会显得自相矛盾,也让用户误以为是显示错误。
   *  因此这里把"开关状态"和"实际在做什么"合并成一句人话。 */
  function renderToggle() {
    if (!panelEl) return;
    const btn = panelEl.shadowRoot.getElementById('toggle');
    if (!btn) return;

    if (!S.enabled) {
      btn.textContent = '已停用';
      btn.className = 'btn off';
      btn.title = '点击开启自动播放与跳过';
      return;
    }

    // 已启用:细分实际状态
    let label = '运行中';
    let title = '当前:自动播放中。点击可关闭';
    switch (S.state) {
      case 'DISABLED':
        label = '运行中(未起播)';
        title = '已启用但尚未开始播放。点击可关闭';
        break;
      case 'BLOCKED':
        label = '运行中(已停下)';
        title = '已启用,但遇到需要人工处理的情况已停止推进。点击可关闭';
        break;
      case 'SKIPPED':
        label = '运行中(跳过中)';
        title = '已启用,正在跳过已看完的课程。点击可关闭';
        break;
      case 'ADVANCED':
        label = '运行中(切集中)';
        title = '已启用,正在切换到下一节。点击可关闭';
        break;
      case 'WAITING_VIDEO':
        label = '运行中(等视频)';
        title = '已启用,正在等待视频加载。点击可关闭';
        break;
      default:
        break;
    }
    btn.textContent = label;
    btn.className = 'btn on';
    btn.title = title;
  }

  function renderPanel() {
    /* 渲染必须"永不抛出"。理由来自一次真实事故:一次编辑事故让
     * panelBody.innerHTML 丢了左侧赋值,面板内容永不更新,而外部只看到
     * "窗口在、内容空白",没有任何报错 —— 用户和我都被误导了好几轮。
     * 这里把整个渲染包起来,出错时至少把错误画进面板,让它可见。 */
    try {
      renderPanelInner();
    } catch (e) {
      renderRenderError(e);
    }
  }

  /** 渲染失败时,尽量把错误本身显示出来(而不是留一片空白)。 */
  function renderRenderError(e) {
    safeLog('渲染面板出错: ' + (e && e.name) + ': ' + (e && e.message));
    try {
      if (!panelEl || !panelBody) return;
      const stack = String((e && e.stack) || '').split('\n').slice(0, 4).join('\n');
      panelBody.innerHTML =
        `<div class="row"><span class="k" style="color:#ff453a">面板渲染出错</span></div>` +
        `<div class="log" style="color:#ff9f0a">${esc(String((e && e.message) || e))}</div>` +
        `<div class="log">${esc(stack)}</div>`;
    } catch { /* 连兜底都失败就只能放弃 */ }
  }

  function renderPanelInner() {
    if (!mayShowPanel()) {
      // 无资格显示:不建面板,但要继续刷新心跳之外的事(例如上报状态)
      return;
    }
    // 有资格 → 取得/刷新所有权心跳。拥有者失联 3 秒后会被别的 frame 接管。
    claimPanel();
    ensurePanel();
    if (!panelEl || !panelBody) return;
    reportStatus();                              // 顺带把状态同步给 popup

    const dot = panelEl.shadowRoot.getElementById('dot');
    const st = panelEl.shadowRoot.getElementById('st');
    const v = S.video;

    renderToggle();     // 按钮状态与面板同步刷新,避免两处不一致
    refreshRateSelect();// 倍速下拉框同步
    refreshMuteSelect();// 静音下拉框同步

    const okStates = ['PLAYING', 'RATE_OK', 'ADVANCED'];
    /* USER_PAUSED 归到"橙色"一类:它不是故障,但确实需要你知道"现在为什么不动"。 */
    const warnStates = ['WAITING_VIDEO', 'GUARD_WAIT', 'RECOVERING', 'STALLED', 'USER_PAUSED'];
    dot.className = 'dot' + (okStates.includes(S.state) ? ' ok'
      : warnStates.includes(S.state) ? ' warn'
      : S.state === 'BLOCKED' ? ' err' : '');
    st.textContent = stateLabel(S.state);

    // 收起形态只需要状态点与按钮,不必重建内容(省开销,也不打断交互)
    if (S.panelView === 'collapsed') return;

    /* ===== 信息分层(本次优化的核心)=====
     * 第一层「常用」:始终显示,只放用户真正会看的几项。
     * 第二层「详细」:默认折叠,放排障用的技术信息。
     * 第三层「日志」:默认折叠、独立开关。
     * 目标:面板默认只占几行,不再一展开就是一大片。 */
    const common = [
      ['进度', v ? `${fmt(v.currentTime)} / ${fmt(v.duration)}` : '—'],
      ['倍速', `${S.targetRate}x → ${S.appliedRate ?? '—'}x`, 'key'],
      ['统计', `推进 ${S.advances} · 跳过 ${S.skips} · 绑定 ${S.boundCount}`],
    ];

    /* 被跳过的未完成小节数 —— "非视频即跳过"策略的代价必须可见,
     * 否则用户不知道整门课为什么没到 100%。 */
    const skippedList = readSkippedList();
    if (skippedList.length) {
      common.push(['已跳过的未完成节', `${skippedList.length} 节(进度不会到 100%)`]);
    }

    /* 后台暂停时,把状态与"怎么彻底避免"直接写在常用区(v2.8)。
     * 教训:v2.7 的日志里写着"请看面板'详细'里的后台说明",而那个说明**根本没做** ——
     * 承诺了却没兑现,比不承诺更糟。现在真的补上了。 */
    if (S.hiddenPaused) {
      common.push(['后台播放', `站点已暂停 · 已自动重试 ${S.hiddenTries || 0} 次`]);
    }
    /* 用户暂停时,把"为什么不动"直接写在常用区 —— 用户第一眼就能看到怎么继续 */
    if (S.userPausedHold) {
      common.push(['暂停', '已按你的暂停停住 —— 点播放器继续']);
    }

    let completion = '尚未检测';
    const c = S.lastCompletionCheck;
    if (c) {
      const short = { icon: '图标', 'pending-tasks': '有待完成任务点',
                      conflict: '判据冲突', 'no-marker': '无完成标记',
                      'no-row': '未定位到章节行', 'active-class': '当前行高亮' }[c.how] || c.how;
      completion = `${c.done ? '已完成 → 跳过' : '未完成 → 播放'} (${short})`;
    }
    common.push(['完成判定', completion]);

    const detailRows = [
      ['页面', shortUrl(location.href)],
      ['视频元素', v ? `${v.id || '(无 id)'} ${v.clientWidth}x${v.clientHeight}` : '未找到'],
      ['静音', v
        ? `${v.muted ? '当前静音' : '当前有声'} · 选择:${
            S.muteChoice === null ? '跟随播放器(不干预)' : (S.muteChoice ? '静音' : '不静音')}`
        : (S.muteChoice === null ? '跟随播放器(不干预)' : (S.muteChoice ? '静音(待视频出现)' : '不静音(待视频出现)'))],
      ['暂停/结束', v ? `${v.paused} / ${v.ended}` : '—'],
      /* 后台播放说明(v2.8,兑现 v2.7 日志里那句承诺) */
      ['后台播放', S.hiddenPaused
        ? `页面不可见,站点已暂停 · 程序自动重试中(已 ${S.hiddenTries || 0} 次,间隔 ${Math.round((S.hiddenDelay || CONFIG.hiddenResumeBaseMs) / 1000)}s)`
        : (document.hidden ? '页面不可见(尚未被暂停)' : '页面可见 · 正常播放')],
      ['想挂机刷课', '把课程页拖成独立窗口放旁边(不要最小化)—— 超星就不会暂停'],
      ['就绪/源', v ? `rs=${v.readyState} ns=${v.networkState} src=${(v.currentSrc || v.src || '空').slice(-16)}` : '—'],
      ['档位候选', v ? JSON.stringify(readRates()) : '—'],
      ['下一节按钮', (() => {
        // 必须在用到时才查:早期版本引用了已删除的 btnInfo,
        // 展开面板直接抛 ReferenceError(靠渲染保护才显示出错误而非空白)。
        const b = findNextButton();
        return b ? `可见 ✓ @${b.frame}` : '未找到/不可见';
      })()],
      ['判定明细', c ? c.evidence : '—'],
      ['卡死恢复', `${S.stalls} 次   暂停恢复 ${S.resumeAttempts} 次`],
    ];

    /* 注意:这里必须显式赋值给 panelBody.innerHTML。
     * 曾经因为一次编辑事故,这行只剩"两段字符串相加"而丢了左侧赋值 ——
     * 表达式照常求值但不产生任何效果,面板内容永远不更新,
     * 表现为"窗口在、但始终空白无日志",极难从外部察觉。 */
    /* 被拦住时给一段醒目说明 + 一键入口。
     * 这是本功能最重要的一环:状态本身不重要,**让用户知道该做什么**才重要。
     * 两种场景文案必须区分 —— 说错了会让人困惑(实测反馈:明明是文本阅读页,
     * 却被告知"请回到视频页")。 */
    const taskBlocked = (S.state === 'BLOCKED' && S.blockedByTask);
    const nonVideoBlocked = taskBlocked && S.blockedKind === 'nonvideo';
    panelBody.innerHTML =
      common.map(([k, val, cls]) =>
        `<div class="row${cls ? ' ' + cls : ''}"><span class="k">${esc(k)}</span><span class="v">${esc(String(val))}</span></div>`
      ).join('') +
      (taskBlocked
        ? (nonVideoBlocked
          ? `<div class="taskbox">
               <div class="t1">⛔ 这一节需要你手动完成</div>
               <div class="t2">本节点不是视频(文本阅读 / 答题),无法自动播放。请在本页完成阅读或作答。</div>
               <div class="t3">完成后程序会自动继续下一节。程序不会替你滑动阅读或作答。</div>
               <button id="openTask" class="btn" style="margin-top:8px;width:100%">打开该节内容</button>
             </div>`
          : `<div class="taskbox">
               <div class="t1">⛔ 本节还有未完成的任务</div>
               <div class="t2">站点不会放行到下一节,自动化已暂停。完成练习题后回到视频页,程序会自动继续。</div>
               <div class="t3">程序不会替你完成任务(那属于伪造学习记录)。</div>
               <button id="openTask" class="btn" style="margin-top:8px;width:100%">打开任务页面</button>
             </div>`)
        : '') +
      // ---- 详细:默认折叠,排障时才展开 ----
      `<div class="sec">
         <div class="sec-hd" id="hd-detail">
           <span>${S.detailOpen ? '▾' : '▸'} 详细</span>
           <span>${S.detailOpen ? '' : '连接状态、档位、判定依据'}</span>
         </div>
         <div class="sec-body${S.detailOpen ? '' : ' hidden'}">
           ${detailRows.map(([k, val]) =>
             `<div class="row"><span class="k">${esc(k)}</span><span class="v">${esc(String(val))}</span></div>`
           ).join('')}
         </div>
       </div>` +
       // ---- 日志:默认折叠,独立开关 ----
       `<div class="sec">
          <div class="sec-hd" id="hd-log">
            <span>${S.logOpen ? '▾' : '▸'} 日志</span>
            <span>${S.logOpen ? `${S.logs.length} 条` : '点击查看'}</span>
          </div>
          <div class="sec-body${S.logOpen ? '' : ' hidden'}">
            <div class="log">${S.logs.slice(-40).map(esc).join('\n') || '(暂无)'}</div>
            <div style="margin-top:6px;color:#8f8770;font-size:10.5px">
              面板消失时,可在控制台执行 <b>__dshDump()</b> 取出完整日志(已自动持久保存)
            </div>
            <div style="margin-top:4px">
              <button id="copyLog" class="btn" style="width:100%">复制完整日志(含其它 frame)</button>
            </div>
          </div>
        </div>`;

    /* 事件必须与渲染同步重绑:每次重建 innerHTML 都会丢掉旧监听。
     * 这里刻意保留在渲染函数内部,而不是在 ensurePanel 里绑一次。 */
    const taskBtn = panelBody.querySelector('#openTask');
    if (taskBtn) {
      taskBtn.addEventListener('click', (e) => { e.stopPropagation(); openTaskPage(); });
    }
    const detailHd = panelBody.querySelector('#hd-detail');
    if (detailHd) detailHd.addEventListener('click', (e) => { e.stopPropagation(); toggleSection('detail'); });
    const logHd = panelBody.querySelector('#hd-log');
    if (logHd) logHd.addEventListener('click', (e) => { e.stopPropagation(); toggleSection('log'); });

    /* 一键复制完整日志(含其它 frame 的持久记录)。
     * 存在意义:遇到"面板随 frame 一起消失"的情况时,用户拿不到日志 ——
     * 这个按钮把跨 frame 的完整历史一次性交给用户,省去手工操作。 */
    const copyBtn = panelBody.querySelector('#copyLog');
    if (copyBtn) {
      copyBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const text = dumpPersistedLog(0);
        try {
          navigator.clipboard.writeText(text);
          copyBtn.textContent = '已复制 ' + text.split('\n').length + ' 行';
        } catch {
          copyBtn.textContent = '复制失败,请用 __dshDump()';
        }
        setTimeout(() => { try { copyBtn.textContent = '复制完整日志(含其它 frame)'; } catch { /* 忽略 */ } }, 2500);
      });
    }
  }

  /** 状态码 → 中文短标签(比原始状态码更直观)。 */
  function stateLabel(state) {
    return ({
      INIT: '初始化', DISABLED: '未运行', PLAYING: '播放中', RESOLVING: '探测中',
      PREPARING: '准备中', WAITING_VIDEO: '等视频', GUARD_WAIT: '待切换',
      ADVANCING: '切集中', SKIPPED: '已跳过', RECOVERING: '恢复中',
      BLOCKED: '已暂停', SKIP_PENDING: '待确认', COMPLETED: '已完成',
      /* v2.6:用户手动暂停后程序停住的状态。文案必须**说清是谁按的、怎么继续** ——
       * 否则用户会以为程序坏了(这正是 v2.5 之前"看着像不听我的"那种困惑)。 */
      USER_PAUSED: '按你的暂停停住',
    })[state] || state;
  }

  /** 打开当前节的任务页面 —— 复用站点自己的入口(onclick 里的 getTeacherAjax)。
   *  刻意不自己拼 URL:让站点用它自己的逻辑跳转,才不会有参数遗漏。 */
  function openTaskPage() {
    try {
      const found = findCurrentRow();
      if (!found || !found.row) {
        log('未能定位当前课程行,无法自动打开任务页,请手动在目录里进入');
        return;
      }
      const nameEl = found.row.querySelector('.posCatalog_name');
      if (nameEl) {
        nameEl.click();     // 站点自己的入口,会正确跳转到含任务的视图
        log('已通过站点入口打开当前节(含任务)');
      } else {
        found.row.click();
        log('已点击当前课程行');
      }
    } catch (e) {
      log('打开任务页失败: ' + (e && e.message));
    }
  }

  function shortUrl(u) {
    try { return u.replace(/^https?:\/\/[^/]+/, '').slice(0, 46); } catch { return u; }
  }
  function fmt(n) {
    if (!Number.isFinite(n)) return String(n);
    const m = Math.floor(n / 60), s = Math.floor(n % 60);
    return `${m}:${String(s).padStart(2, '0')}`;
  }
  function esc(s) {
    return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  /* ==================== 倍速:只从档位集取值 ==================== */
  /** 读 UI 档位菜单。真机文本形如 "2x" / "1x, 选择"。 */
  function readRates() {
    const root = document.querySelector(SEL.rateRoot);
    const set = new Set();
    if (root) {
      for (const item of root.querySelectorAll(SEL.rateItems)) {
        const m = /^(\d+(?:\.\d+)?)\s*(?:x|X|×|倍速|倍)?\s*(?:[,，].*)?$/.exec(
          (item.textContent || '').trim());
        if (m) {
          const n = Number(m[1]);
          if (n > 0) set.add(n);
        }
      }
    }
    const arr = Array.from(set).sort((a, b) => a - b);
    return arr.length ? arr : [0.5, 1, 1.25, 1.5, 2];  // 真机实测档位
  }

  /**
   * 应用倍速:只写档位集内的值,写完校验,失败按档位降级。
   * 绝不写超范围值 —— 真机实测 video.js 对超范围值会回落到 1x(而非夹取到 2x)。
   */
  function applyRate(why) {
    const v = S.video;
    if (!v) return null;
    const levels = readRates().filter((r) => r <= S.targetRate);
    for (let i = levels.length - 1; i >= 0; i--) {
      const want = levels[i];
      try {
        v.playbackRate = want;
        // 属性未被重写(实测),写入后立刻校验即可
        if (v.playbackRate === want) {
          if (S.appliedRate !== want) {
            S.appliedRate = want;
            log(`倍速 ${want}x 生效${why ? ' (' + why + ')' : ''}`);
          }
          keepPitch(v);
          return want;
        }
      } catch { /* 继续降级 */ }
    }
    if (S.appliedRate !== null) { S.appliedRate = null; log('倍速应用失败,已放弃'); }
    return null;
  }

  function keepPitch(v) {
    try {
      if ('preservesPitch' in v) v.preservesPitch = true;
      if ('webkitPreservesPitch' in v) v.webkitPreservesPitch = true;
    } catch { /* 忽略 */ }
  }

  /* ==================== 静音选择(v2.4 新增功能模块)====================
   * 需求:用户可以选择"是否静音"(自己选,程序不替他决定)。
   *
   * ===== 为什么是**三态**而不是布尔 =====
   * 直觉写法是 `muted: true|false`(默认 false)。但这个默认值会主动去改页面:
   * 一旦默认"不静音",程序就会在**每次绑定视频时把 muted 写成 false** ——
   *   1. 这改变了老用户原本的行为(他们没要求过任何静音相关的操作);
   *   2. 更实际的后果:浏览器普遍**只允许静音的视频自动播放**(autoplay policy),
   *      强行取消静音可能让 `play()` 被拒绝 → 视频根本起不来,
   *      等于用一个新功能破坏掉原有功能。
   * 因此取三态:`null`(跟随播放器,程序一行都不碰)→ 保留现有行为;
   *             `true` / `false` —— 用户明确选过,才按照选择去设。
   *
   * ===== 为什么"写过就校验" =====
   * 与倍速同一套纪律:写完立刻读回确认。区别在于 `muted` 是普通布尔属性,
   * 没有 video.js 那种"超范围值静默回落"的陷阱,因此不需要档位集与降级。
   *
   * ===== 与用户手动操作的关系 =====
   * 面板上的选择是**唯一的真值来源**:如果站点或播放器按钮把状态改掉,
   * 看门狗会按你的选择改回来(只记一次日志,不刷屏)。
   * 这与"手动暂停优先"不冲突 —— 暂停是**动作**,静音是**已表达过的偏好**。
   * 但**关闭总开关后不再干预**:停用状态下的静音状态由你完全掌控。 */

  /** 把存储里读到的原始值解析成三态。容忍多种写法,避免以后改存储格式时读错。 */
  function parseMuteChoice(raw) {
    if (raw === true || raw === 'mute' || raw === 'on' || raw === 'true') return true;
    if (raw === false || raw === 'sound' || raw === 'off' || raw === 'false') return false;
    if (raw === null || raw === undefined || raw === 'auto' || raw === '') return null;
    return null;      // 无法识别的值一律按"未选择"处理(不干预最安全)
  }

  /** 按用户选择设置静音。返回最终确认生效的状态,失败返回 null。
   *  用户没选过(null)时**直接返回,绝不写这个属性**。 */
  function applyMute(why) {
    const v = S.video;
    if (!v) return null;
    const want = S.muteChoice;
    if (want === null) return null;                 // 未选择 → 不干预(保持播放器原样)

    try {
      if (v.muted === want) {                       // 已经是目标状态:无需写入
        S.appliedMute = want;
        return want;
      }
      v.muted = want;
      if (v.muted === want) {                       // 写后校验
        if (S.appliedMute !== want) {
          S.appliedMute = want;
          log(`${want ? '已静音' : '已取消静音'}${why ? ' (' + why + ')' : ''}`);
        }
        return want;
      }
      log(`静音设置未生效:期望 muted=${want},实际仍为 ${v.muted}(站点可能锁定了该属性)`);
    } catch (e) {
      log('静音设置失败: ' + (e && e.message));
    }
    return null;
  }

  /** 用户在下拉框里选择了"是否静音"。 */
  function setMuteChoice(choice) {
    const want = parseMuteChoice(choice);
    if (want === null) {
      log('忽略无效的静音选择');
      return;
    }
    S.muteChoice = want;
    S.appliedMute = null;          // 重新评估,让日志如实反映本次切换
    S.muteDriftLogged = false;

    try {
      if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
        chrome.storage.local.set({ [STORAGE_KEY_MUTE]: want });
      }
    } catch { /* 忽略 */ }

    const applied = applyMute('用户选择');
    const word = want ? '静音' : '不静音';
    if (applied === want) {
      log(`已按你的选择设为「${word}」,切集 / 刷新后依然保持`);
    } else if (!S.video) {
      log(`已记住你的选择:「${word}」—— 当前没有视频,出现视频后立即生效`);
    } else {
      log(`「${word}」未能生效,请稍后再试或查看上面的原因`);
    }
    renderPanel();
  }

  /** 让面板下拉框与当前选择保持一致。 */
  function refreshMuteSelect() {
    if (!panelEl) return;
    const sel = panelEl.shadowRoot.getElementById('mute');
    if (!sel) return;
    const want = S.muteChoice === null ? 'auto' : (S.muteChoice ? 'mute' : 'sound');
    if (sel.value !== want) sel.value = want;

    /* 工具提示里把三态讲清楚 —— 用户最容易困惑的就是"跟随"和"有声"的区别。 */
    sel.title = '选择是否静音\n' +
      '静音 / 有声:按你的选择设置视频声音,切集、刷新后依然保持;\n' +
      '  若站点把状态改掉,程序会按你的选择改回来。\n' +
      '跟随(默认):程序完全不碰静音状态,由播放器自己决定。\n' +
      '  —— 浏览器普遍只允许"静音的视频"自动播放,因此默认不强行取消静音。';
  }

  /* ==================== 视频定位 ==================== */
  function findVideo() {
    for (const sel of [SEL.video, ...SEL.videoFallbacks]) {
      const el = document.querySelector(sel);
      if (el) return el;
    }
    return null;
  }

  /* ==================== 下一节:跨 frame 查找 ====================
   * 真机联调发现的关键事实:content script 运行在播放器 frame
   * (/ananas/modules/video/),而"下一节"按钮在**上一层**的章节卡片页
   * (/mooc-ans/knowledge/cards)。只在当前 frame 查会永远找不到。
   *
   * 层级(实测):
   *   top (studentstudy)
   *    └─ #iframe (knowledge/cards)   ← 按钮在这一层
   *       └─ ananas/modules/video      ← content.js 在这里
   *
   * 因此逐层向上(必要时再向下兜底)查找,且每层都必须校验可见性
   * —— 真机里同名按钮有可见与隐藏两组。
   */
  const FRAME_CHAIN = (() => {
    const chain = [];
    let w = window;
    let depth = 0;
    while (w && depth++ < 6) {
      chain.push(w);
      if (w === w.parent) break;
      try { w = w.parent; } catch { break; }   // 跨域时停止
    }
    return chain;
  })();

  /** 元素是否真实可见(尺寸 + 未被 display/visibility 隐藏)。 */
  function isVisibleEl(el) {
    try {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      let cur = el, depth = 0;
      while (cur && depth++ < 15) {
        const st = cur.style;
        if (st && (st.display === 'none' || st.visibility === 'hidden')) return false;
        cur = cur.parentElement;
      }
      return true;
    } catch {
      return false;
    }
  }

  /** 在指定 document 内查找可见的下一节按钮。 */
  function findInDoc(doc) {
    if (!doc) return null;
    const sels = [SEL.nextLesson, ...SEL.nextFallbacks, '.keepLearning'];
    for (const sel of sels) {
      let list = [];
      try { list = Array.from(doc.querySelectorAll(sel)); } catch { list = []; }
      for (const el of list) if (isVisibleEl(el)) return el;
    }
    return null;
  }

  /** 跨 frame 查找:先当前 frame,再逐层向上,最后向下兜底。 */
  function findNextButton() {
    const own = findInDoc(document);
    if (own) return { el: own, frame: 'self' };

    for (let i = 1; i < FRAME_CHAIN.length; i++) {
      const w = FRAME_CHAIN[i];
      let doc = null;
      try { doc = w.document; } catch { continue; }   // 跨域跳过
      const el = findInDoc(doc);
      if (el) return { el, frame: i === 1 ? 'parent' : 'ancestor-' + i };
    }

    // 向下兜底:某些模板把按钮放在子 iframe 里
    for (let i = 0; i < FRAME_CHAIN.length; i++) {
      const w = FRAME_CHAIN[i];
      let subs = [];
      try { subs = Array.from(w.frames || []); } catch { subs = []; }
      for (const sub of subs) {
        let doc = null;
        try { doc = sub.document; } catch { continue; }
        const el = findInDoc(doc);
        if (el) return { el, frame: 'child' };
      }
    }
    return null;
  }

  /** 诊断:列出完整 frame 树里每一层的"下一节"候选数与可见数。
   *  联调时这一行就能判断按钮到底存在不存在、在哪一层、是否可见。 */
  function diagnoseFrames() {
    const parts = [];
    const seen = new Set();
    let visited = 0;

    const describe = (w, label) => {
      if (visited++ > 30) return;
      let href = '(跨域)';
      try { href = w.location.href.replace(/^https?:\/\/[^/]+/, '').slice(0, 34); } catch { /* 跨域 */ }
      let total = -1, visible = -1;
      try {
        const doc = w.document;
        const list = [];
        for (const sel of [SEL.nextLesson, ...SEL.nextFallbacks]) {
          list.push(...Array.from(doc.querySelectorAll(sel)));
        }
        total = list.length;
        visible = list.filter(isVisibleEl).length;
      } catch { total = -1; visible = -1; }
      parts.push(`${label}[候选${total}/可见${visible}] ${href}`);
    };

    describe(window, 'self');
    FRAME_CHAIN.slice(1).forEach((w, i) => describe(w, i === 0 ? 'parent' : 'anc' + (i + 1)));

    // 再向下扫一遍所有子 frame(不重复访问)
    const queue = [];
    try { queue.push(...Array.from(window.frames || [])); } catch { /* 忽略 */ }
    for (const w of FRAME_CHAIN) {
      try { queue.push(...Array.from(w.frames || [])); } catch { /* 跨域 */ }
    }
    queue.forEach((w) => {
      if (seen.has(w)) return;
      seen.add(w);
      describe(w, 'child');
    });

    return parts.join(' | ');
  }

  /* ==================== 播放控制 ==================== */
  function doPlay(why) {
    const v = S.video;
    if (!v || !canAutoResume(Date.now())) return;
    setPlaylistTurn('active');
    const p = v.play();
    if (p && typeof p.catch === 'function') {
      p.catch((e) => {
        const name = e && e.name;
        /* AbortError 是良性的:它表示"这个 play() 请求被后来的 play()/load() 取代了",
         * 真机联调里出现过一次(重复 bind 导致连续两次 play)。
         * 它不是播放失败,不该按错误刷屏,也不该计入恢复次数。 */
        if (name === 'AbortError') return;
        log(`play() 被拒绝: ${name}${why ? ' (' + why + ')' : ''}`);
      });
    }
  }

  /* ==================== 多视频章节联播 ====================
   * 旧实现把"一个 <video> ended"直接等同于"整个章节结束"。但多视频章节里,
   * 下一集常由站点在同一个播放器实例中加载:
   *   - 复用同一个 <video>,只替换 src/currentSrc;
   *   - 先 emptied/loadstart,再延迟加载元数据;
   *   - 或替换成另一个 <video> 元素。
   * 如果 ended 后 3 秒就点章节"下一节",第二集会被整段跳过。
   *
   * 这里把 ended 后的流程改成:保存快照 → 观察联播信号 → 确认没有后续视频
   * 才推进章节。所有判断都是只读 DOM/媒体属性,不调用任何上报接口。 */
  function videoSource(v) {
    try { return String((v && (v.currentSrc || v.src)) || ''); } catch { return ''; }
  }

  /** 保存 ended 时的独立快照。不能只保存元素引用:同元素换源后旧值已经丢了。 */
  function snapshotVideo(v) {
    if (!v) return null;
    let duration = NaN;
    let currentTime = NaN;
    let ended = false;
    try { duration = v.duration; } catch { /* 元素已移除 */ }
    try { currentTime = v.currentTime; } catch { /* 元素已移除 */ }
    try { ended = !!v.ended; } catch { /* 元素已移除 */ }
    return { el: v, src: videoSource(v), duration, currentTime, ended };
  }

  /** 当前视频是否已经是 ended 快照之后的"下一集"(含同元素换源/重播)。 */
  function isPlaylistContinuation(v, previous) {
    if (!v || !previous) return false;
    if (v !== previous.el) return true;

    const src = videoSource(v);
    if (src && previous.src && src !== previous.src) return true;

    let duration = NaN;
    let currentTime = NaN;
    let ended = true;
    let paused = true;
    try { duration = v.duration; } catch { /* 忽略 */ }
    try { currentTime = v.currentTime; } catch { /* 忽略 */ }
    try { ended = !!v.ended; } catch { /* 忽略 */ }
    try { paused = !!v.paused; } catch { /* 忽略 */ }
    if (Number.isFinite(duration) && Number.isFinite(previous.duration) &&
        Math.abs(duration - previous.duration) > 1) return true;

    /* 同源重播也算当前章节仍有视频内容,不能点章节下一节。 */
    /* 空 src/NaN 时长的瞬时 emptied 不算联播;必须真的开始播放或已有新时长。 */
    return previous.ended && !ended && !paused && Number.isFinite(currentTime) &&
           currentTime < Math.max(2, (Number.isFinite(previous.duration) ? previous.duration : 0) * 0.1);
  }

  /** 找一个同时存在的其它视频元素(某些模板会把两集都留在 DOM 中)。 */
  function findAnotherVideo(previous) {
    const old = previous && previous.el;
    let list = [];
    try { list = Array.from(document.querySelectorAll('video')); } catch { return null; }
    for (const v of list) {
      if (v === old || !isVisibleEl(v)) continue;
      if (!videoSource(v)) continue;
      try { if (v.ended) continue; } catch { /* 忽略已移除元素 */ }
      return v;
    }
    return null;
  }

  /** 当前章节内并列的视频 iframe(真实 1.2 模板:两个 ans-insertvideo-module)。 */
  function playlistFrames() {
    try {
      const selfEl = window.frameElement;
      const doc = selfEl && selfEl.ownerDocument;
      if (!doc) return [];
      return Array.from(doc.querySelectorAll(
        'iframe.ans-insertvideo-online, iframe.ans-insertvideo-module, iframe[src*="/ananas/modules/video/"]'
      ));
    } catch { return []; }
  }

  /** iframe 共用外层 DOM。按页面顺序选出唯一一个尚未交接的播放器。 */
  function ownsPlaylistTurn() {
    const frames = playlistFrames();
    if (frames.length < 2) return true;
    const self = window.frameElement;
    if (!frames.includes(self)) return true;
    return frames.find(isPendingPlaylistFrame) === self;
  }

  function isPendingPlaylistFrame(frame, index, frames) {
    const turn = frame.getAttribute('data-dsh-playlist-turn');
    if (turn === 'released') return false;
    // 保留最后一个播放器处理整节结束。当前播放周期内等实际结束，
    // 因为超星可能在进度达到 90% 时就标记任务点完成。
    return turn === 'active' || index === frames.length - 1 ||
      !frame.closest('.ans-job-finished');
  }

  function setPlaylistTurn(turn) {
    const frames = playlistFrames();
    const self = window.frameElement;
    if (frames.length > 1 && frames.includes(self)) {
      self.setAttribute('data-dsh-playlist-turn', turn);
    }
  }

  /** 找到当前视频后面的同章节视频 iframe;找不到就绝不能调用站点联播函数。 */
  function findNextPlaylistFrame() {
    const list = playlistFrames();
    const selfEl = window.frameElement;
    const index = list.indexOf(selfEl);
    if (index < 0) return null;
    return list.find((frame, i) => i > index && isPendingPlaylistFrame(frame, i, list)) || null;
  }

  function playlistFrameStarted(frame) {
    if (!frame || !isVisibleEl(frame)) return false;
    try {
      const doc = frame.contentDocument;
      const video = doc && doc.querySelector('video');
      return !!(video && !video.paused && !video.ended && video.currentTime > 0);
    } catch { return false; }
  }

  /** 同章节下一个视频 frame 已接管:旧 frame 不再点章节下一节。 */
  function handoffPlaylistFrame(frame) {
    clearPlaylistWatch();
    S.advanceScheduled = false;
    S.advanceDone = true;
    S.state = 'ADVANCED';
    log('检测到同章节下一个视频 iframe 已显示,联播交接完成(不点章节下一节)');
    renderPanel();
  }

  /** 请求站点自己的联播入口。调用前必须确认确有下一个视频 iframe。
   *  站点 chapterPlayNextVideo() 会显示下一个 iframe 并点击其播放按钮;
   *  这是站点提供的正常"下一集"操作,不是章节导航,也不触碰上报接口。 */
  function requestPlaylistNextVideo(nextFrame) {
    if (!nextFrame) return false;
    try {
      const frames = playlistFrames();
      if (frames[frames.indexOf(window.frameElement) + 1] === nextFrame &&
          typeof window.chapterPlayNextVideo === 'function') {
        window.chapterPlayNextVideo();
        return true;
      }
    } catch (e) { log('站点联播入口调用失败,尝试直接显示下一视频: ' + (e && e.message)); }

    /* 兜底:只操作已经确认存在的同章节视频 iframe,绝不回退到章节下一节。 */
    try {
      nextFrame.style.display = 'block';
      const doc = nextFrame.contentDocument;
      const v = doc && doc.querySelector('video');
      if (v && (!v.paused || v.ended)) return true;
      const btn = doc && doc.querySelector('.vjs-big-play-button');
      if (btn && isVisibleEl(btn) && typeof btn.click === 'function') btn.click();
      else if (v && typeof v.play === 'function') {
        v.play()?.catch(() => {}); // 下一 frame 的看门狗继续处理起播受限。
      }
      return true;
    } catch (e) {
      log('直接切换同章节视频 iframe 失败: ' + (e && e.message));
      return false;
    }
  }

  function waitForPlaylistFrame(frame, startedAt) {
    if (!S.enabled) return;
    if (playlistFrameStarted(frame)) { handoffPlaylistFrame(frame); return; }
    if (Date.now() - startedAt >= CONFIG.playlistButtonWaitMs) {
      /* 已确认同章节还有视频,超时也不能点章节下一节把它跳过。 */
      clearPlaylistWatch();
      S.advanceScheduled = false;
      S.advanceDone = true;
      S.state = 'WAITING_VIDEO';
      log('同章节下一个视频 iframe 尚未就绪,已停止本章节推进,等待其自行加载');
      renderPanel();
      return;
    }
    /* content script 运行在 isolated world,通常拿不到页面的 chapterPlayNextVideo;
     * 直接 DOM 兜底可能第一次点击时下一 frame 尚未渲染播放按钮,因此短暂重试。 */
    S.playlistButtonTries = (S.playlistButtonTries || 0) + 1;
    if (S.playlistButtonTries % 4 === 0) requestPlaylistNextVideo(frame);
    S.playlistPollTimer = setTimeout(() => waitForPlaylistFrame(frame, startedAt), CONFIG.playlistPollMs);
  }

  /** 排除章节导航/任务弹窗,避免把"下一节"误当成播放器内的"下一集"。 */
  function isPlaylistNextControl(el) {
    if (!el || !isVisibleEl(el)) return false;
    try {
      if (el.closest && el.closest('#coursetree, .posCatalog_select, .jobFinishTip, #prevNextFocusNext')) {
        return false;
      }
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
      if (/(^|\s)(disabled|disable)(\s|$)/i.test(String(el.className || ''))) return false;

      const text = String(el.textContent || '').replace(/\s+/g, ' ').trim();
      const label = [el.getAttribute('title'), el.getAttribute('aria-label'), el.getAttribute('data-title')]
        .filter(Boolean).join(' ');
      if (/^(?:播放)?(?:下一个|下个)视频$|^(?:播放)?下一集$/.test(text)) return true;
      return /(?:下一个|下个)视频|下一集/.test(label);
    } catch { return false; }
  }

  /** 只在播放器附近查找"下一集"控件,绝不使用章节树的下一节入口。 */
  function findPlaylistNextButton() {
    const selectors = [
      '.vjs-next-button', '.vjs-next-video', '.next-video', '.next-video-btn',
      '.nextVideo', '.nextVideoBtn', '[data-action="next-video"]', '[data-action="nextVideo"]',
    ];
    for (const sel of selectors) {
      let list = [];
      try { list = Array.from(document.querySelectorAll(sel)); } catch { list = []; }
      for (const el of list) if (isPlaylistNextControl(el)) return { el, frame: 'self' };
    }

    /* 文本兜底:限定在视频祖先与常见播放器容器内,避免扫到课程目录。 */
    const roots = [];
    let cur = S.video;
    for (let i = 0; cur && i < 6; i++, cur = cur.parentElement) roots.push(cur);
    try {
      roots.push(...Array.from(document.querySelectorAll('.video-js, .prism-player, [class*="player"]')));
    } catch { /* 忽略 */ }
    const seen = new Set();
    for (const root of roots) {
      if (!root || seen.has(root)) continue;
      seen.add(root);
      let list = [];
      try { list = Array.from(root.querySelectorAll('button, a, [role="button"], span, div')); } catch { list = []; }
      for (const el of list) if (isPlaylistNextControl(el)) return { el, frame: 'self' };
    }
    return null;
  }

  function clearPlaylistWatch() {
    try { clearTimeout(S.guardTimer); } catch { /* 忽略 */ }
    try { clearTimeout(S.playlistPollTimer); } catch { /* 忽略 */ }
    try { clearInterval(S.playlistPollTimer); } catch { /* 忽略 */ }
    S.guardTimer = null;
    S.playlistPollTimer = null;
    S.endedSnapshot = null;
    S.playlistButtonTries = 0;
  }

  /** 已确认联播:撤销章节推进,继续服务当前章节里的下一集。 */
  function acceptPlaylistContinuation(v, why) {
    if (!S.enabled || !v) return false;
    clearPlaylistWatch();
    S.advanceScheduled = false;
    S.advanceDone = false;
    S.advanceRetries = 0;
    S.playingLogged = false;
    S.state = 'PLAYING';
    log(`检测到同章节联播:${why};取消章节推进,继续播放后续视频`);
    if (v !== S.video) bind(v);
    else {
      S.lastTime = v.currentTime;
      S.lastTick = Date.now();
      S.startAttempts = 0;
      S.noSourceTicks = 0;
      applyRate('联播切集');
      applyMute('联播切集');
      if (v.paused && !v.ended) doPlay('联播切集');
    }
    noteVideoBeat('联播切集');
    renderPanel();
    return true;
  }

  /** 观察期内持续检查换源、进度归零、新元素三种联播信号。 */
  function watchPlaylistContinuation(previous) {
    try { clearInterval(S.playlistPollTimer); } catch { /* 忽略 */ }
    S.playlistPollTimer = setInterval(() => {
      if (!S.enabled) { clearPlaylistWatch(); return; }
      const current = S.video;
      if (isPlaylistContinuation(current, previous)) {
        acceptPlaylistContinuation(current, '同一播放器已换源或进度归零');
        return;
      }
      const another = findAnotherVideo(previous);
      if (another) acceptPlaylistContinuation(another, '发现新的视频元素');
    }, CONFIG.playlistPollMs);
  }

  /** 播放器内"下一集"点击后,继续等它加载;失败才回退到章节下一节。 */
  function waitForPlaylistButton(previous, startedAt) {
    if (!S.enabled) return;
    if (isPlaylistContinuation(S.video, previous)) {
      acceptPlaylistContinuation(S.video, '下一集控件已触发换源');
      return;
    }
    const another = findAnotherVideo(previous);
    if (another) { acceptPlaylistContinuation(another, '下一集控件已加载新视频'); return; }

    if (Date.now() - startedAt >= CONFIG.playlistButtonWaitMs) {
      log('播放器内"下一集"控件点击后仍未检测到换源,回退到章节下一节');
      clearPlaylistWatch();
      advanceToNext(false, 'playlist-timeout');
      return;
    }
    S.playlistPollTimer = setTimeout(() => waitForPlaylistButton(previous, startedAt), CONFIG.playlistPollMs);
  }

  /** 播完后先等站点上报,再观察同章节联播;确认没有后续视频才点章节下一节。 */
  function scheduleAdvance(at) {
    if (S.advanceScheduled || S.advanceDone || !ownsPlaylistTurn()) return;
    const v = S.video;
    if (!v) return;
    S.advanceScheduled = true;
    S.endedSnapshot = snapshotVideo(v);
    S.playlistButtonTries = 0;

    const waitMs = Math.max(CONFIG.guardWaitMs, CONFIG.playlistWaitMs);
    S.state = 'GUARD_WAIT';
    log(`已播完(${fmt(at)}),等待 ${waitMs}ms 确认是否还有同章节联播视频`);
    renderPanel();
    watchPlaylistContinuation(S.endedSnapshot);

    clearTimeout(S.guardTimer);
    S.guardTimer = setTimeout(() => {
      S.guardTimer = null;
      if (!S.enabled) return;
      const previous = S.endedSnapshot;
      if (!previous) return;

      if (isPlaylistContinuation(S.video, previous)) {
        acceptPlaylistContinuation(S.video, '观察期结束时已换源或进度归零');
        return;
      }
      const another = findAnotherVideo(previous);
      if (another) { acceptPlaylistContinuation(another, '观察期结束时发现新视频元素'); return; }

      const nextFrame = findNextPlaylistFrame();
      if (nextFrame) {
        setPlaylistTurn('released');
        if (playlistFrameStarted(nextFrame)) { handoffPlaylistFrame(nextFrame); return; }
        S.state = 'ADVANCING';
        log('发现同章节下一个视频 iframe,调用站点联播入口(不是章节下一节)');
        renderPanel();
        if (requestPlaylistNextVideo(nextFrame)) {
          waitForPlaylistFrame(nextFrame, Date.now());
          return;
        }
        log('站点联播入口不可用;保留当前章节,不点击章节下一节');
        S.advanceDone = true;
        S.state = 'WAITING_VIDEO';
        renderPanel();
        return;
      }

      try { clearInterval(S.playlistPollTimer); } catch { /* 忽略 */ }
      S.playlistPollTimer = null;
      const next = findPlaylistNextButton();
      if (next && S.playlistButtonTries === 0) {
        S.playlistButtonTries++;
        S.state = 'ADVANCING';
        log('点击播放器内"下一集"控件(不是章节下一节)');
        renderPanel();
        try { next.el.click(); } catch (e) { log('点击播放器内下一集失败: ' + (e && e.message)); }
        waitForPlaylistButton(previous, Date.now());
        return;
      }

      log('未检测到同章节后续视频,推进到下一节');
      clearPlaylistWatch();
      advanceToNext(false);
    }, waitMs);
  }

  /** 推进到下一节。
   *  forced=true 表示"跳过当前节点",此时不检查播放是否结束。
   *  reason 说明本次推进的来由:
   *    'nonvideo' —— 本节点不是视频(要走完整的三道闸门复核);
   *    'completed' —— 视频已看完的节点(此时**确实有视频**,不能套用非视频的闸门);
   *    其他/省略    —— 正常播放结束后的推进。 */
  function advanceToNext(forced, reason) {
    if (!ownsPlaylistTurn()) return;
    /* 已确认要离开当前章节,取消尚未结束的联播观察,避免迟到的换源信号又拦回来。 */
    clearPlaylistWatch();
    /* 非视频跳过必须在这里再复验一次 —— 这是最后一道防线。
     * 注意只对 'nonvideo' 生效:跳过"已看完"的节点时本来就存在视频元素,
     * 若一并否决,会把正常功能也一起关掉。 */
    if (reason === 'nonvideo' && !canConcludeNonVideo()) {
      releaseSkipLock();
      clearAdvance();
      S.state = 'PLAYING';
      log('推进被取消:此刻已检测到视频(不按非视频节点处理)');
      log(`  依据:${videoDiagText()}`);
      renderPanel();
      return;
    }

    if (S.advances >= CONFIG.maxAdvances) {
      S.advanceDone = true;
      S.state = 'BLOCKED';
      log('已达单次会话推进上限,停止');
      renderPanel();
      return;
    }

    const found = findNextButton();
    if (!found) {
      /* ===== 找不到可见的"下一节":先别急着判死刑(v2.5)===
       * 真实日志:视频播完后 3 秒去点按钮,那一刻站点正在换视图 → 按钮确实不可见;
       * v2.4 直接钻进"一次性终止",整场自动化就此停住,面板只有一句
       * "若是最后一节则属正常;否则请把上面这行发给开发者" —— 用户完全无从下手。
       *
       * 现在分三步:
       *   ① 短重试:可能只是还没渲染出来(3s → 8s → 20s);
       *   ② 仍找不到 + 本节还有未完成任务点 → 走"被任务拦住"流程:
       *      橙色提示 + 系统通知 + 一键打开任务页,把**真正的原因**说清楚;
       *   ③ 其余情况才按"找不到按钮"报告。 */

      /* 每次失败都要把跨 frame 锁还回去 —— 否则别的 frame 必须等 TTL(8 秒)
       * 过期才敢重试:真机日志里正是这个 8 秒节奏,白烧三次才触发熔断。 */
      releaseSkipLock();

      const tries = (S.advanceRetries = (S.advanceRetries || 0) + 1);
      const delays = CONFIG.advanceRetryMs;
      if (tries <= delays.length) {
        const waitMs = delays[tries - 1];
        S.state = 'ADVANCING';
        log(`暂未找到可见的"下一节"按钮,${Math.round(waitMs / 1000)} 秒后重试` +
            `(第 ${tries}/${delays.length} 次)`);
        renderPanel();
        clearTimeout(S.advanceTimer);
        S.advanceTimer = setTimeout(() => {
          S.advanceTimer = null;
          if (!S.enabled) return;               // 停用后不得再动作
          advanceToNext(forced, reason);
        }, waitMs);
        return;
      }

      S.advanceDone = true;
      const why = reason === 'nonvideo' ? '(跳过非视频节点时)'
                : forced ? '(跳过已看完时)' : '';
      log(`已重试 ${delays.length} 次仍找不到可见的"下一节"按钮` + why);
      log('  各层候选数: ' + diagnoseFrames());

      /* ② 本节仍有未完成任务点 —— 这才是真正的原因,必须说清楚并给出出口。
       * 站点在"视频看完但还有任务点"时会把页面切到任务视图,并隐藏"下一节";
       * 这是站点的正常拦截,不是我们的故障。 */
      let taskBlocked = false;
      try { taskBlocked = isTaskBlocked(); } catch { taskBlocked = false; }
      if (taskBlocked) {
        log('  原因判定:本节仍有未完成任务点,站点已把页面切到任务视图并隐藏了"下一节"');
        log('           属于站点的正常拦截(不是故障);请完成该任务点后继续');
        enterTaskBlocked('播完/跳过时找不到"下一节",且本节仍有未完成任务点', 'video');
        return;
      }

      S.state = 'BLOCKED';
      log('  若这确实是最后一节则属正常;否则请手动点一次"下一节",');
      log('  并把上面那行"各层候选数"发给开发者(它能直接看出按钮在哪一层、是否可见)');
      renderPanel();
      return;
    }

    S.advanceRetries = 0;                 // 点成功 → 重试计数归零
    clearTimeout(S.advanceTimer);
    S.advanceTimer = null;
    S.advances++;
    S.advanceDone = true;
    S.state = 'ADVANCED';
    log(`点击下一节(第 ${S.advances} 次,来源=${found.frame}` +
        `${reason === 'nonvideo' ? ' · 跳过非视频节点' : reason === 'completed' ? ' · 跳过已看完' : ''})`);
    renderPanel();
    try {
      found.el.click();
    } catch (e) {
      log('点击失败: ' + (e && e.message));
    }

    /* 记录"刚做了推进" —— 如果站点随即卸载了本 frame,
     * 接管的顶层 frame 靠这个标记把流程接下去(见 readAdvance 的说明)。 */
    noteAdvance();

    /* 点击后必须处理可能出现的"任务点确认弹窗"。
     *
     * 站点逻辑(从 PCount.next 与 showCheckDiv 源码读出):
     *   点"下一节" → PCount.next(..., checkType=true)
     *     → checkJob() 发现有未完成任务
     *     → showCheckDiv(true) 弹出 .jobFinishTip
     *     → return(跳转被中断,等用户选择)
     *   弹窗里 .nextChapter 的 onclick 是:
     *     closeDeleteWindow(); PCount.next(...)   ← 注意:参数里没有 checkType
     *     因此这一次会真正跳转。
     *
     * 所以"选择继续下一节"是站点明确提供的正常操作 ——
     * 与"替用户完成任务点"是两件完全不同的事。这里只自动化前者。 */
    scheduleConfirmDialog();

    scheduleRescan('切集后重新定位视频');
  }

  /** 处理"当前章节还有任务点未完成,是否去完成?"确认弹窗。
   *
   *  弹窗结构(从站点 showCheckDiv 源码与真实 HTML 读出):
   *    div.maskDiv.jobFinishTip
   *      └─ div.popDiv.wid440
   *           ├─ p.popWord2.jobLimitTip   "当前章节还有任务点未完成,是否去完成?"
   *           └─ div.popBottom
   *                ├─ a.preChapter   上一节(此行显示时隐藏)
   *                ├─ a.nextChapter  下一节  ← 我们要点这个
   *                └─ a.popMoveDele  去学习(去完成任务点)
   *
   *  弹窗位于**祖先 frame 的文档**(按钮和 PCount 都在 top 学生页),
   *  而内容脚本运行在播放器 frame,所以必须跨 frame 查找。
   *
   *  合规边界:只点"下一节"这一个选项,绝不点"去学习"、绝不代替用户做题。 */
  function scheduleConfirmDialog() {
    if (S.confirmHandled) return;
    S.confirmHandled = true;

    // showCheckDiv 在 click 的同步流程里被调用,给站点一点渲染时间
    setTimeout(() => {
      if (!S.enabled) return;
      const hit = findConfirmDialog();
      if (!hit) {
        log('未出现任务点确认弹窗(本节无需确认,或站点未拦截)');
        return;
      }
      log(`检测到任务点确认弹窗 @${hit.where}: "${hit.text}"`);
      if (hit.direction === 'previous') {
        log('  弹窗里只有"上一节"方向,不点击(可能与预期方向相反)');
        return;
      }
      log('  选择"继续下一节"(等价于你手动点它;不会替你完成任务点)');
      try {
        hit.el.click();
        log('  已点击弹窗里的"继续下一节"');
      } catch (e) {
        log('  点击弹窗选项失败: ' + (e && e.message));
      }
    }, 600);
  }

  /** 跨 frame 查找任务点确认弹窗里"继续下一节"的选项。 */
  function findConfirmDialog() {
    const scopes = [{ w: window, where: 'self' }];
    FRAME_CHAIN.slice(1).forEach((w, i) => {
      scopes.push({ w, where: i === 0 ? 'parent' : 'anc' + (i + 1) });
    });

    for (const { w, where } of scopes) {
      let doc = null;
      try { doc = w.document; } catch { continue; }        // 跨域跳过
      if (!doc) continue;
      try {
        const tip = doc.querySelector('.jobFinishTip');
        if (!tip) continue;
        const text = (tip.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40);
        // 只认"下一节"这一个选项
        const next = tip.querySelector('.nextChapter');
        if (next && isVisibleEl(next)) return { el: next, where, text };

        /* 关键边界:兜底**绝不能包含 .popMoveDele**(那是"去学习"按钮)。
         * 早先版本把它写进了兜底列表,一旦 .nextChapter 不可见就会点"去学习",
         * 把用户送进任务页 —— 与"继续下一节"的需求正好相反。
         * 宁可什么都不做并报告,也不要误点方向相反的按钮。 */
        const pre = tip.querySelector('.preChapter');
        if (pre && isVisibleEl(pre)) {
          // 出现了"上一节"方向,说明这不是"下一节"场景,交给调用方判断
          return { el: pre, where, text, direction: 'previous' };
        }
        log(`  弹窗存在但"下一节"选项不可见 @${where}(可能已是最后一节)`);
      } catch { /* 忽略单个 frame 的异常 */ }
    }
    return null;
  }

  /** 切集/重载后重新找视频并重新绑定。
   *
   *  ===== 本轮增强:验证"点击是否真的生效" =====
   *  真实故障:视频播完后点了下一节(日志显示"点击下一节(第 1 次)"),
   *  之后面板变成"视频未找到",再没有下文。
   *  根因是 advanceToNext **只 click() 却从不校验结果** —— 和早期
   *  "设完倍速不校验""调完 play() 不校验"是同一类错误。
   *
   *  现在补齐三件事:
   *    1. 记录切换前后的 URL,用来判断站点到底有没有导航;
   *    2. 放宽"新视频"的判据 —— 站点可能**复用同一个 <video> 元素只换源**,
   *       此时元素引用不变,用"元素不同"去判断会永远等不到;
   *    3. 超时后打印完整诊断(URL/元素/就绪状态),避免又一次"静默失败"。
   */
  function scheduleRescan(why) {
    const oldVideo = S.video;
    const oldSrc = oldVideo ? (oldVideo.currentSrc || oldVideo.src || '') : '';
    const oldDuration = oldVideo ? oldVideo.duration : NaN;
    const urlBefore = location.href;

    S.video = null;
    S.boundToVideo = null;           // 允许重新挂监听
    S.appliedRate = null;
    S.lastTime = 0;
    S.state = 'ADVANCING';
    renderPanel();

    /** 判断某个元素是否算"新的一集"。 */
    const isNewLesson = (v) => {
      if (!v) return false;
      if (v !== oldVideo) return true;                    // 换了元素:显然是新的
      // 同一个元素:看源或时长是否变了(站点复用播放器的常见做法)
      const src = v.currentSrc || v.src || '';
      if (src && oldSrc && src !== oldSrc) return true;
      if (Number.isFinite(v.duration) && Number.isFinite(oldDuration) &&
          Math.abs(v.duration - oldDuration) > 1) return true;
      return false;
    };

    let tries = 0;
    const iv = setInterval(() => {
      tries++;
      if (!S.enabled) { clearInterval(iv); return; }

      const v = findVideo();
      if (isNewLesson(v)) {
        clearInterval(iv);
        const urlAfter = location.href;
        log(`${why}: 找到新视频(第 ${tries} 次探测)`);
        log(`  切换校验: URL ${urlBefore === urlAfter ? '未变(站内局部切换)' : '已变化'} | ` +
            `元素复用=${v === oldVideo} | 新时长=${fmt(v.duration)}`);
        bind(v);
        return;
      }

      if (tries === 4) {
        // 2 秒后仍没变化 → 说明点击可能没生效,给出明确提示
        log(`点击后 ${(tries * 0.5).toFixed(1)}s 视频未变化,继续等待…`);
        log(`  当前 URL: ${shortUrl(location.href)}`);
        log(`  元素状态: ${v ? `发现 video(时长=${fmt(v.duration)} 进度=${fmt(v.currentTime)})` : '未发现 video'}`);
      }

      if (tries > 20) {   // 约 10 秒
        clearInterval(iv);

        const urlChanged = urlBefore !== location.href;
        const hasVideoNow = !!findVideo();

        /* ===== 判定"当前节点不是视频,应当跳过" =====
         * 真实故障:视频播完切到"纯测验 / 文字阅读"节点时,那里没有 <video>,
         * 播放器 frame 也被卸载 —— 程序傻等 10 秒后停住,用户看到的是"没反应"。
         *
         * 判据(两个信号同时成立才跳,避免误判):
         *   1. URL 变了  → 入口点击生效了,站点确实切了节点;
         *   2. 找不到 video → 新节点不含视频。
         *
         * 注意这里**不再附加 isTaskBlocked() 条件**。曾经写成
         * `!hasVideoNow && !isTaskBlocked()` 才跳 —— 结果"有任务点的文档/测验节点"
         * 既不跳、也等不到视频,彻底卡死(实测反馈)。
         * "有任务点"只影响**是否该跳过**,不影响**是否该继续等视频**:
         * 没有视频就永远等不到,该走下面的分支去决定"跳过还是请人工处理"。 */
        if (urlChanged && !hasVideoNow) {
          log('当前节点不是视频(未找到 <video>)—— 这是测验或文档类节点');
          log(`  切换后 URL: ${shortUrl(location.href)}`);
          S.state = 'SKIPPING';
          renderPanel();
          skipNonVideoNode();
          return;
        }

        S.state = 'WAITING_VIDEO';
        log('重新定位视频超时(10s)—— 诊断信息:');
        log(`  切换前 URL: ${shortUrl(urlBefore)}`);
        log(`  切换后 URL: ${shortUrl(location.href)}`);
        log(`  URL 是否变化: ${urlChanged ? '是' : '否(说明入口点击可能未生效)'}`);
        log(`  当前是否还能找到 video: ${hasVideoNow ? '能' : '不能'}`);

        /* 先判断是不是"被未完成任务拦住" —— 这是最常见也最容易被误判为卡死的情形。
         * 判据来自站点自己的数据:当前章节行是否还有待完成任务点。 */
        if (isTaskBlocked()) {
          enterTaskBlocked('切集后长时间无新视频,且本节仍有未完成任务点');
        } else {
          log('  已改由 MutationObserver 继续等待');
          renderPanel();
          watchForNewVideo(oldVideo);
        }
      }
    }, 500);
  }

  /* ==================== 跳过非视频节点(测验 / 文档 / 讨论)====================
   * 这些节点在课程里很常见:视频播完后可能跟一个测验、一段阅读材料。
   * 它们**没有 <video>**,所以"等视频"这条路永远走不通。
   *
   * 处理方式:把它们当作"队列里的非视频项"直接跳过,继续推进下一节 ——
   * 与 readme 里描述的 SKIPPING 状态一致,并且有熔断上限防失控。
   *
   * 合规边界:只做"跳过不看的节点"这一步(等价于你手动点下一节),
   * **不会**去答卷、不会修改任何作答内容、不会伪造完成状态。
   *
   * ===== 关键:跳过计数必须跨页面持久化 =====
   * 每次切换节点都会重新加载 content script,内存里的计数会被清零 ——
   * 那样"连续跳过 15 次就熔断"的保险等于没有。因此用 sessionStorage 存
   * 到顶层窗口:同一标签页内跨页面共享,关闭标签页自动清空。
   */
  const SKIP_KEY = '__dsh_skip_stat__';

  /* ==================== 被跳过的未完成小节清单 ====================
   * "非视频即跳过"策略有一个必须让用户知道的代价:
   * **被跳过的小节会留成"未完成"**,整门课进度到不了 100%。
   * 因此这里记录清单 —— 既是提醒,也方便日后回头补。
   * 存在 sessionStorage(跨页面保留、关标签页清空)。
   */
  const SKIPPED_KEY = '__dsh_skipped_list__';

  function noteSkippedUnfinished(cur, hadAdvance) {
    try {
      const raw = window.top.sessionStorage.getItem(SKIPPED_KEY);
      const list = raw ? JSON.parse(raw) : [];
      const id = (() => {
        try {
          const p = new URLSearchParams(location.search);
          return p.get('chapterId') || p.get('knowledgeid') || location.href;
        } catch { return location.href; }
      })();
      if (list.some((e) => e.id === id)) return;      // 已记录过,不重复
      list.push({
        id,
        title: (cur && cur.evidence ? String(cur.evidence).slice(0, 40) : ''),
        at: Date.now(),
        kind: hadAdvance ? 'nonvideo' : 'unfinished',
      });
      window.top.sessionStorage.setItem(SKIPPED_KEY, JSON.stringify(list.slice(-50)));
    } catch { /* 存储不可用时忽略 */ }
  }

  function readSkippedList() {
    try {
      const raw = window.top.sessionStorage.getItem(SKIPPED_KEY);
      return raw ? JSON.parse(raw) : [];
    } catch { return []; }
  }

  function clearSkippedList() {
    try { window.top.sessionStorage.removeItem(SKIPPED_KEY); } catch { /* 忽略 */ }
  }

  /* ===== 熔断判据的最终形态:检测"卡在同一个节点" =====
   * 演进过程(每一步都是被实测推着走的):
   *   ① 累计跳过 > 15 次就停 —— 学生跳到课程末尾一片已完成的课,
   *      连续跳过几十节完全正常,却被"保护"得停下。判据太紧。
   *   ② 改成"30 秒内 > 10 次" —— 仍然太紧:快速跳过是**用户要的功能**,
   *      实测连续跳 33 节是正常使用,却又被熔断。
   *   ③ 现在:**只看"节点有没有变化"**。
   *      真正需要防的是"点了下一节但停在原地"这类死循环,
   *      特征是**同一个节点被反复处理**。因此记录最近几次跳过的节点 id,
   *      若连续多次都是同一个节点 → 判定卡住,停下报告。
   *      正常的连续跳过(每个节点 id 都不同)则一律放行,不再有次数焦虑。 */
  const SKIP_WINDOW_MS = 30000;      // 仅用于展示"近期跳过次数"
  const SAME_NODE_MAX = 3;           // 同一节点连续被跳过多少次算卡住
  const TOTAL_SOFT_MAX = 300;        // 总量兜底:极大量跳过时提示(不阻断)

  function readSkipStat() {
    try {
      const raw = window.top.sessionStorage.getItem(SKIP_KEY);
      if (raw) {
        const o = JSON.parse(raw);
        const now = Date.now();
        const hits = Array.isArray(o.hits) ? o.hits.filter((t) => now - t < SKIP_WINDOW_MS) : [];
        return {
          hits,
          total: o.total || 0,
          recentNodes: Array.isArray(o.recentNodes) ? o.recentNodes : [],
          at: o.at || 0,
          lastNode: o.lastNode || '',
          lastAt: o.lastAt || 0,
        };
      }
    } catch { /* 跨域或存储不可用 */ }
    return { hits: [], total: 0, recentNodes: [], at: 0, lastNode: '', lastAt: 0 };
  }

  function writeSkipStat(stat) {
    try {
      stat.at = Date.now();
      window.top.sessionStorage.setItem(SKIP_KEY, JSON.stringify(stat));
    } catch { /* 忽略 */ }
  }

  function clearSkipStat() {
    try { window.top.sessionStorage.removeItem(SKIP_KEY); } catch { /* 忽略 */ }
  }

  /* ==================== 跨 frame 交接标记 ====================
   * 真实故障:播放器 frame 里点"下一节"后,**站点会把播放器 frame 整个卸载** ——
   * 那个 content script 实例连同它的定时器、日志、面板一起被销毁。
   * 如果新节点是"纯测验 / 文档"(没有 <video>),接管页面的顶层 frame 实例
   * 只会"等视频",于是表现为"程序直接关闭了"。
   *
   * 解决办法:把"刚才做了推进"这件事记到 sessionStorage(同一标签页跨 frame
   * 共享),顶层 frame 读到这个标记且发现自己这里没有视频时,就继续往下跳。
   * 这是唯一能在"原实例已死"的前提下把流程接上的办法。
   */
  const ADVANCE_KEY = '__dsh_last_advance__';

  /** 记录"刚刚执行了推进",供接管的 frame 读取。 */
  function noteAdvance() {
    try {
      window.top.sessionStorage.setItem(ADVANCE_KEY, JSON.stringify({
        at: Date.now(),
        from: location.href,
      }));
    } catch { /* 忽略 */ }
  }

  /** 读取推进标记;超过 30 秒视为过期(避免历史标记误触发)。 */
  function readAdvance() {
    try {
      const raw = window.top.sessionStorage.getItem(ADVANCE_KEY);
      if (!raw) return null;
      const o = JSON.parse(raw);
      if (Date.now() - (o.at || 0) > 30000) return null;
      return o;
    } catch { return null; }
  }

  function clearAdvance() {
    try { window.top.sessionStorage.removeItem(ADVANCE_KEY); } catch { /* 忽略 */ }
  }

  function skipNonVideoNode() {
    /* ===== 第 3 道闸门:动手之前,把"有没有视频"重新问一遍 =====
     * 从"决定跳过"到"真正点击"之间隔着 800ms,视频完全可能在这段时间里加载出来
     * —— v2.2 的事故正是死在这里(视频 200ms 就出现了,点击照样在 800ms 落下)。
     * 因此这里**不信任何上游结论**,重新验证;不成立就立刻撤销已排定的动作。 */
    if (!S.enabled) return;
    if (!canConcludeNonVideo()) {
      log('放弃跳过:此刻已检测到视频,或仍在观察期内');
      log(`  依据:${videoDiagText()}`);
      cancelPendingSkip('跳过非视频节点的前置判据不成立');
      S.state = S.video ? 'PLAYING' : 'WAITING_VIDEO';
      renderPanel();
      return;
    }

    const nodeKey = currentNodeKey();
    const now = Date.now();

    /* ===== 同一节点只允许一个 frame 发起跳过 =====
     * 真实故障:一次从视频节点切到文档节点,5 个 frame 各自判定"应当跳过"并
     * 分别计数(日志里看到 21→22→23→25→26),还会各点一次"下一节"。
     * 锁按**节点**互斥 —— 所有 frame 用同一个 nodeKey(见 currentNodeKey)。 */
    const lock = readSkipLock();
    if (lock && lock.key === nodeKey && (now - lock.at) < SKIP_LOCK_TTL) return;

    const stat = readSkipStat();

    /* 同一个节点在 5 秒内只处理一次(跨 frame 共享,用 nodeKey 而不是本 frame 的 URL)。 */
    if (stat.lastNode === nodeKey && stat.lastAt && (now - stat.lastAt) < 5000) {
      return;                       // 同一个节点,已经在处理了
    }

    stat.hits.push(now);
    stat.total = (stat.total || 0) + 1;
    stat.lastNode = nodeKey;
    stat.lastAt = now;

    /* 记录最近处理过的节点 id,用于判断"是否卡在同一个节点"。 */
    stat.recentNodes = (stat.recentNodes || []).concat([nodeKey]).slice(-6);
    writeSkipStat(stat);
    S.skips++;

    /* ===== 唯一的熔断判据:卡在同一个节点 =====
     * 真正需要防的是"点了下一节但停在原地"的死循环,特征是**同一个节点反复被处理**。
     * 正常的连续跳过(每个节点 id 都不同)一律放行 —— 快速跳过本来就是用户要的功能。 */
    const tail = stat.recentNodes.slice(-SAME_NODE_MAX);
    if (tail.length === SAME_NODE_MAX && tail.every((x) => x === tail[0])) {
      S.state = 'BLOCKED';
      log(`⛔ 连续 ${SAME_NODE_MAX} 次都停在同一个节点(${String(nodeKey).slice(0, 24)}),已停止`);
      log('  这通常意味着"下一节"按钮点击无效,或页面结构有变化');
      log('  请手动点一次"下一节"确认站点是否正常');
      renderPanel();
      return;
    }

    const inWindow = stat.hits.length;

    /* ===== 判定详情只由"真正要动手的 frame"打印(v2.9)=====
     * 走到这里说明:本 frame 已抢到跨 frame 锁、且本节点还没被处理过 ——
     * 也就是**只有本 frame 会真的去点"下一节"**。
     *
     * 为什么要挪到这里:页面上有 6 个 about:blank 子 frame,每个都会独立判定
     * "当前节点不是视频";v2.5 的去重只做到"同一 frame 同一节点一次",
     * 于是真机日志里一个节点就有 18 行(6 frame × 3 行),而动手的只有 1 个。
     * 现在详情跟着**动作**走 —— 这正是 v2.5 定下的原则"日志跟着动作走,
     * 不跟着 tick 走",当时只做了一半。
     *
     * 证据在动作侧重新取一次:多花一次 isCurrentLessonCompleted() 的代价,
     * 换来的是"日志里出现的每一行都对应一件真实发生的事"。 */
    log(`当前节点不是视频 → 跳过 · 观察期 ${Math.round(nodeAgeMs())}ms 内全树均无视频`);
    try {
      const cur = isCurrentLessonCompleted();
      if (cur && cur.evidence) log(`  该节状态: ${cur.evidence}`);
    } catch { /* 判定失败不影响跳过 */ }
    log(`  视频证据: ${videoDiagText()}`);
    log(`跳过非视频节点(累计 ${stat.total} 次,近 30 秒 ${inWindow} 次) · 节点=${String(nodeKey).slice(0, 24)}`);
    if (stat.total === TOTAL_SOFT_MAX) {
      log(`  注意:已累计跳过 ${stat.total} 节,规模异常 —— 若课程正常请忽略此提示`);
    }

    S.advanceDone = false;      // 允许对下一个节点再次推进
    S.advanceScheduled = false;

    writeSkipLock(nodeKey);     // 抢锁:同一节点在 TTL 内只由本 frame 推进

    /* 稍等再推进:给站点渲染"下一节"按钮的时间。
     *
     * 这个定时器**必须可撤销** —— v2.3 的核心修复。
     * 排定之后只要本 frame 绑上了视频,就由 cancelPendingSkip() 立刻取消,
     * 并且在真正点击之前再验一次视频证据(见下)。 */
    clearTimeout(S.skipTimer);
    S.skipTimer = setTimeout(() => {
      S.skipTimer = null;
      if (!S.enabled) { releaseSkipLock(); return; }

      /* ===== 最后一次复核:整个修复里最关键的一段 =====
       * 800ms 足够视频完成"插入 DOM → 加载元数据"的全过程。 */
      if (!canConcludeNonVideo()) {
        releaseSkipLock();
        clearAdvance();
        log('视频已出现,取消本次跳过(非视频判定作废,改回正常播放)');
        log(`  依据:${videoDiagText()}`);
        S.state = 'PLAYING';
        renderPanel();
        return;
      }
      advanceToNext(true, 'nonvideo');
    }, 800);
  }

  /* ==================== 被"未完成任务"拦住的处理 ====================
   * 真实场景:某节的视频播完了,但该节还有练习题/讨论等任务点。
   * 站点此时**不会**切到下一节的视频,而是把页面引向任务视图 ——
   * 那里没有 <video>,于是我们的 rescan 找不到视频。
   *
   * 正确做法不是想办法绕过(那等于作弊),而是:
   *   1. 明确识别这个状态;
   *   2. 暂停自动化并**清楚地告诉用户要做什么**;
   *   3. 提供一键直达任务页的入口,省去手动翻找。
   */
  function isTaskBlocked() {
    try {
      const cur = S.lastCompletionCheck || isCurrentLessonCompleted();
      // pending-tasks 说明该节仍有待完成任务点;conflict 也算有未完成
      if (cur && (cur.how === 'pending-tasks' || cur.how === 'conflict')) return true;
      // 兜底:直接看章节行里的任务点计数
      const row = findCurrentRow();
      if (row && row.row) {
        const inp = row.row.querySelector('.jobUnfinishCount');
        if (inp && Number(inp.value || 0) > 0) return true;
      }
    } catch { /* 判定失败则不认为是任务阻塞,避免误报 */ }
    return false;
  }

  /** 进入"被任务拦住"状态:停止推进、明确告知、给出入口。 */
  function enterTaskBlocked(why, kind) {
    S.state = 'BLOCKED';
    S.blockedByTask = true;          // 面板据此显示"未完成任务"说明与入口

    /* 两种场景的文案必须区分,否则会误导用户:
     *   'video' —— 视频看完了,但还有练习没做;
     *   'nonvideo' —— 这个节点根本不是视频(文本阅读/答题),需要你手动完成。
     * 第二种是实测反馈的核心场景:用户看到"请完成练习题后回到视频页"会困惑,
     * 因为他压根不在视频页上。 */
    const isNonVideo = (kind === 'nonvideo');
    S.blockedKind = isNonVideo ? 'nonvideo' : 'video';

    const pending = (() => {
      try {
        const row = findCurrentRow();
        const inp = row && row.row ? row.row.querySelector('.jobUnfinishCount') : null;
        return inp ? Number(inp.value || 0) : 0;
      } catch { return 0; }
    })();

    if (isNonVideo) {
      log('⛔ 这个节点不是视频(文本阅读 / 答题),需要你手动完成 —— 自动化已暂停');
      log(`  待完成任务点: ${pending || '未知'} 个`);
      log('  请在本页完成阅读或答题;程序会在你完成后自动继续下一节。');
      log('  (程序不会替你滑动阅读或作答 —— 那属于伪造学习记录)');
      notify(
        '需要你手动完成这一节',
        '当前小节不是视频(文本阅读或答题),无法自动播放。完成后程序会自动继续。'
      );
    } else {
      log('⛔ 本节还有未完成的任务,站点不会放行到下一节 —— 自动化已暂停');
      if (why) log(`  原因: ${why}`);
      log(`  待完成任务点: ${pending || '未知'} 个`);
      log('  请完成练习题后回到视频页;程序会在你完成后自动继续。');
      log('  (程序不会替你跳过任务 —— 那属于伪造学习记录)');
      notify(
        '有未完成的任务,已暂停',
        '本节视频已看完,但还有练习题未完成。完成后回到视频页即可继续自动播放。'
      );
    }

    renderPanel();
  }

  /** 等待一集新视频出现。
   *  判据与 scheduleRescan 保持一致:元素不同,或同元素但源/时长变了。 */
  function watchForNewVideo(oldVideo) {
    const oldSrc = oldVideo ? (oldVideo.currentSrc || oldVideo.src || '') : '';
    const oldDuration = oldVideo ? oldVideo.duration : NaN;

    const pick = () => {
      const v = findVideo();
      if (!v) return null;
      if (v !== oldVideo) return v;
      const src = v.currentSrc || v.src || '';
      if (src && oldSrc && src !== oldSrc) return v;
      if (Number.isFinite(v.duration) && Number.isFinite(oldDuration) &&
          Math.abs(v.duration - oldDuration) > 1) return v;
      return null;
    };

    const found = pick();
    if (found) { bind(found); return; }

    const mo = new MutationObserver(() => {
      if (!S.enabled) { mo.disconnect(); return; }
      const v = pick();
      if (v) { mo.disconnect(); log('MutationObserver 捕获到新视频'); bind(v); }
    });
    mo.observe(document.documentElement, { childList: true, subtree: true });
    setTimeout(() => mo.disconnect(), 120000);   // 2 分钟后放弃观察,避免泄漏
  }

  /* ==================== 绑定与事件 ==================== */
  /** 解除视频上的全部监听。stop() 与换元素时都要调用 ——
   *  只清定时器而留着监听器,程序停用后仍会响应 pause/ended 并抢回播放。 */
  function unbind(prev) {
    if (!prev) return;
    try {
      prev.removeEventListener('ended', onEnded);
      prev.removeEventListener('playing', onPlaying);
      prev.removeEventListener('loadedmetadata', onMeta);
      prev.removeEventListener('durationchange', onPlaylistMedia);
      prev.removeEventListener('timeupdate', onPlaylistMedia);
      prev.removeEventListener('seeking', onPlaylistMedia);
      prev.removeEventListener('pause', onPause);
    } catch { /* 元素已移除时忽略 */ }
  }

  /** 用户意图检测:暂停后短时间内出现点击/按键,即认定是用户自己暂停的。
   *  程序调用 pause() 不会产生这些输入事件,因此可以据此区分来源。
   *  属于启发式判断,但方向是安全的:**宁可少恢复,不可抢用户的操作**。
   *
   *  **一个 frame 内只挂一次**。早期版本用可重置的标志位,导致每次
   *  绑定/重新启用都往 document 上追加一层监听器(实测绑 3 次 → 一次点击记 3 次)。
   *  匿名监听无法移除,所以这里改用"永不复位的标志 + 面板点击过滤"来保证唯一性。 */
  function attachUserIntentListeners() {
    if (S.intentListenersInstalled) return;      // 永不复位:监听器只装一次
    S.intentListenersInstalled = true;
    try {
      document.addEventListener('pointerdown', (e) => markUserPaused('点击页面', e), true);
      document.addEventListener('keydown', (e) => {
        if (e.key === ' ' || e.key === 'k' || e.key === 'K') markUserPaused('按下播放/暂停键', e);
      }, true);
    } catch { /* 忽略 */ }
  }

  function bind(v) {
    /* 闸门:同一个元素**且监听器仍在**时只绑定一次。
     * 真机联调发现 MutationObserver 与兜底轮询会先后命中同一个 <video>
     * (实测相差 0.1 秒),导致 bind() 跑两次 → 同一元素挂上两套监听器,
     * 将来一次 ended 会触发两次推进逻辑。
     *
     * 判断条件必须包含 boundToVideo 而不是只看 S.video:
     * stop() 会解绑监听但**保留** S.video 引用(为了重新启用时能唤醒),
     * 此时必须允许重新挂监听,否则重新开启后收不到任何视频事件
     * —— 实测反馈过"重新开启后不自动播放"这个 bug。 */
    if (v === S.video && S.boundToVideo === v) return;
    if (S.boundToVideo && S.boundToVideo !== v) unbind(S.boundToVideo);
    /* 绑定新元素意味着进入了新的播放周期;旧的 ended/联播观察不能带过来。 */
    clearPlaylistWatch();

    /* ===== 视频出现了,立刻撤销"跳过非视频节点"的全部安排 =====
     * 这是 v2.3 修复"每节都跳过"事故的落点之一:
     * 本 frame 判过"没有视频"并排好了 800ms 后点下一节,而视频随后才插进 DOM
     * (真机实测 0.2~0.4 秒)。只要绑上了视频,就把那个定时器、那个跨 frame
     * 交接标记、以及"本节点已有人在跳"的锁一起作废。 */
    cancelPendingSkip('本 frame 已绑定到视频');
    noteVideoBeat('绑定视频');
    releaseSkipLock();            // 本节点不再有跳过动作在飞,把锁还回去
    /* 已排定的"重试点下一节"也要撤销:新视频都绑上了,再点就把这一节点走了。
     * 重试计数同时归零 —— 那是**上一个节点**的失败记录,不该带到新视频上。 */
    clearTimeout(S.advanceTimer);
    S.advanceTimer = null;
    S.advanceRetries = 0;

    S.video = v;
    S.stalls = 0;
    S.advanceScheduled = false;   // 新视频开始 → 重置一次性闸门
    S.advanceDone = false;
    S.blockedByTask = false;      // 能绑到新视频,说明任务阻塞已解除(或换了节)
    S.confirmHandled = false;     // 新的推进周期,允许再处理一次确认弹窗
    S.startAttempts = 0;          // 起播重试计数(每次绑定重新计)
    S.playingLogged = false;      // "已开始播放"每次绑定只记一行
    S.noSourceTicks = 0;          // 无源观察计数
    S.resumeAttempts = 0;
    S.targetRate = S.userRate ?? CONFIG.targetRate;
    S.boundCount = (S.boundCount || 0) + 1;
    keepPitch(v);
    applyRate('绑定');
    /* 静音选择在**每次绑定**时应用:切集后是全新的 <video> 元素,
     * 它的 muted 由站点决定,不会继承上一集的状态。 */
    S.appliedMute = null;
    applyMute('绑定');

    v.addEventListener('ended', onEnded);
    v.addEventListener('playing', onPlaying);
    v.addEventListener('loadedmetadata', onMeta);
    v.addEventListener('durationchange', onPlaylistMedia);
    v.addEventListener('timeupdate', onPlaylistMedia);
    v.addEventListener('seeking', onPlaylistMedia);
    v.addEventListener('pause', onPause);
    S.boundToVideo = v;              // 记录"监听已挂上"
    attachUserIntentListeners();     // 用于区分"用户暂停"与"站点暂停"
    S.rateSelectSig = '';            // 让下拉框按新的目标值重建

    log(`已绑定视频 #${S.boundCount}: duration=${fmt(v.duration)} paused=${v.paused} currentTime=${fmt(v.currentTime)}`);

    /* 跳过"已看完"的节点:在起播之前判断,避免白白重播一遍。
     * 注意时序 —— 绑定瞬间 duration 常常还是 NaN(源未加载),
     * 因此这里只做一次快速判断;拿不到结论时由看门狗持续复查。 */
    if (CONFIG.skipCompleted && ownsPlaylistTurn()) {
      const done = detectCompleted(v);
      if (done) {
        S.state = 'SKIPPED';
        log(`判定为已看完 → 跳过: ${done.reason}`);
        renderPanel();
        skipCompleted(done.reason);
        return;                       // 不再起播
      }
    }

    startWatchdog();

    if (!ownsPlaylistTurn()) {
      S.state = 'WAITING_VIDEO';
      renderPanel();
      return;
    }

    if (v.paused && !v.ended) {
      S.state = 'PLAYING';
      doPlay('自动起播');
    } else {
      S.state = 'PLAYING';
      if (!v.ended) setPlaylistTurn('active');
    }
    renderPanel();
  }

  function onEnded() {
    const v = S.video;
    if (!v) return;
    const dur = v.duration;
    const nearEnd = Number.isFinite(dur) && v.currentTime >= dur - 1.0;
    log(`ended 事件: currentTime=${fmt(v.currentTime)} duration=${fmt(dur)} nearEnd=${nearEnd}`);
    if (nearEnd || !Number.isFinite(dur)) scheduleAdvance(v.currentTime);
  }

  /** 媒体状态变化是联播的最早信号;只在 ended 观察期内处理,正常播放零开销。 */
  function onPlaylistMedia() {
    if (!S.advanceScheduled || !S.endedSnapshot) return;
    if (isPlaylistContinuation(S.video, S.endedSnapshot)) {
      acceptPlaylistContinuation(S.video, '媒体事件报告已加载后续视频');
    }
  }

  function onPlaying() {
    if (!ownsPlaylistTurn()) return;
    setPlaylistTurn('active');
    onPlaylistMedia();
    /* ===== 视频重新播起来了 → 解除"用户暂停"的持久标记 =====
     * 触发来源不区分:你自己点了播放器、站点自己起播、或者换了新视频 ——
     * 只要画面在动,就说明"暂停"这件事已经过去,自动化可以继续。
     * 这是持久标记的**唯一正常解除口**(另有开关切换/绑定新视频时的清理)。 */
    clearUserPauseHold('playing');
    /* ===== v2.9:"后台暂停"状态只允许在**页面可见**时解除 =====
     * 曾经的写法是无条件清掉它 —— 而后台恢复**每次都会让视频短暂播放**,
     * 于是 playing 事件把它清成 false,下一次 pause 又走"首次"分支:
     * 重试计数被清零、退避间隔被清零、提示重复打印。
     * 真机日志的后果:回到前台时小结写着"自动恢复尝试了 **0** 次",
     * 而那句"程序将自动持续重试恢复"在几十分钟里出现了 5 次。
     *
     * 教训与 S.stalls 那次**一模一样**:瞬时成功(一个毫秒级的 playing 事件)
     * 不等于问题已解除。**凡是用"短暂成功信号"去清状态,都要先问一句:
     * 这个信号能证明问题真的过去了吗?** */
    if (!document.hidden) S.hiddenPaused = false;
    /* 记一行"真的播起来了"(v2.7)。
     * 以前这件事靠看门狗里那句日志,而它被 onPlaying 清零计数后**永远不会打印**,
     * 于是日志无法回答"视频到底有没有播起来" —— 而这是最常被问的问题。 */
    if (!S.playingLogged) {
      S.playingLogged = true;
      log(`视频已开始播放(第 ${S.boundCount || 1} 个绑定,${fmt(S.video && S.video.currentTime)}s 处)`);
    }
    S.state = 'PLAYING';
    S.resumeAttempts = 0;        // 成功播放即清零,避免历史计数误触发上限
    /* 注意:**不在这里清 S.stalls**(v2.8)。
     * "连续卡死"的语义是"一直没有播放进展",而我们的 play() 每次都能让本事件
     * 短暂触发(站点往往毫秒后又暂停),于是计数被反复清零 ——
     * 真机日志里永远是"(第 1 次)",上限保护形同虚设。
     * 现在只在**看门狗观察到 currentTime 真的推进**时才清零。 */
    S.startAttempts = 0;         // 已确认播起来,清空起播重试计数
    S.noSourceTicks = 0;
    S.consecutiveSkips = 0;      // 真的播起来了 → 连续跳过熔断计数清零
    clearSkipStat();             // 跨页面持久化的计数也一并清零
    clearAdvance();              // 交接标记作废(流程已正常接上)
    applyRate('playing 复核');   // 切清晰度等会重置倍速,这里静默纠正
    applyMute('playing 复核');   // 站点起播时可能自行改回有声,这里按你的选择纠正
    renderPanel();
  }

  function onMeta() {
    onPlaylistMedia();
    keepPitch(S.video);
    S.startAttempts = 0;         // 元数据就绪说明源已加载,重新给起播机会
    S.noSourceTicks = 0;
    applyRate('元数据就绪');
    applyMute('元数据就绪');
    renderPanel();
  }

  /* ==================== 暂停处理:用户意图优先 ====================
   * 真实事故:用户手动点暂停后,程序在 0.8 秒后把视频抢回播放。
   * 根因是"意外暂停自动恢复"只判断了 !ended 就恢复,无法区分**谁**暂停的。
   *
   * 现在的要求是:**用户手动暂停优先级最高**。判断方式见 markUserPaused()。
   * 宁可少恢复(漏掉站点自己的暂停),也不可抢用户的操作 ——
   * 因为抢用户操作是"工具失控",漏恢复只是"工具没帮上忙"。
   *
   * ===== v2.6:从"让路 5 秒"升级为"一直让路" =====
   * 真机日志(2026-09)露出马脚:
   *   ```
   *   16:58:37 检测到用户暂停意图(点击页面)—— 不再自动恢复
   *   16:58:37 pause 事件 (ended=false)
   *   16:58:41 视频已经走到 8:50 的末尾并 ended        ← 暂停若真生效,它不可能自己走完
   *   ```
   * 两处根因:
   *   ① **看门狗每秒调用的 ensureStarted() 完全不看这个标记** —— 它只看 S.enabled,
   *      发现视频暂停就 doPlay(),于是你的暂停在 1 秒内被抢回去;
   *   ② 标记本身 5 秒就自动过期,所以就算补上看门狗,5 秒后照样恢复。
   * 换句话说:那句"不再自动恢复"的日志**是假的**。
   *
   * 现在拆成"短归因 + 持久决定":
   *   - 归因窗口(USER_PAUSE_ATTRIB_MS)仍然短 —— 只为判断"这次暂停是不是你干的",
   *     窗口短才不会被站点自己的暂停误判;
   *   - 一旦判定是你干的,置**持久标记** userPausedHold,看门狗与自动恢复都必须绕开它;
   *   - 解除的唯一条件:视频**重新播起来**(playing 事件)—— 无论你自己点的播放,
   *     还是站点自己起播,都算这件事过去了,自动化随之恢复;
   *   - 停用/重新开启开关、绑定新视频也会清掉它(那是新的上下文)。
   * 面板会显示「按你的暂停停住」,让你知道它为什么不动、以及点播放器就能继续。
   */

  /** 这次停顿是否应归因于"用户主动暂停"?
   *  纯函数(只读状态 + 时间),便于行为测试。 */
  function isUserPauseIntent(now) {
    const t = Number(S.userPausedAt) || 0;
    if (!t) return false;
    return (Number(now) || 0) - t <= CONFIG.userPauseAttribMs;
  }

  /** ===== 唯一的"能不能自动恢复播放"判据 =====
   *
   * 为什么要把判断收成一个函数:v2.5 的事故形态是
   * **"同一个条件被抄在两处,其中一处忘了写"** ——
   * `onPause` 的延时回调看了用户暂停标记,而看门狗每秒调用的 `ensureStarted()`
   * 没看,于是"尊重用户暂停"这件事只成立了一半,用户按下的暂停在 1 秒内被抢回去。
   *
   * 现在所有"想让它重新播起来"的路径都必须先问这个函数,
   * 增删条件只需要改这一处,就不会再出现"某条路径漏判"。
   */
  function canAutoResume(now) {
    if (!S.enabled) return false;                       // 已停用:绝不干预
    if (S.userPausedHold) return false;                 // 用户按的暂停 → 持久让路
    if (isUserPauseIntent(now)) return false;           // 归因窗口内也不抢
    return ownsPlaylistTurn();
  }

  /** 置"用户暂停"持久标记。返回是否发生了变化(便于日志与测试)。 */
  function setUserPauseHold(now) {
    if (S.userPausedHold) return false;
    S.userPausedHold = true;
    S.state = 'USER_PAUSED';
    log('已按你的暂停停住 —— 在你让视频重新播起来之前,程序不会自动恢复');
    log('  (点播放器上的播放按钮即可继续;或关掉再打开一次开关)');
    return true;
  }

  /** 解除"用户暂停"持久标记。返回是否发生了变化。
   *  唯一的正常解除口是"视频重新播起来了"(playing 事件);开关与换节点也会清。 */
  function clearUserPauseHold(why) {
    if (!S.userPausedHold) return false;
    S.userPausedHold = false;
    S.userPausedAt = 0;
    log(`视频已重新播放 —— 退出"按你的暂停停住",自动化恢复${why ? '(' + why + ')' : ''}`);
    return true;
  }

  /** 面板与日志共用的一句话:当前为什么停在暂停状态。 */
  function pauseHoldReason() {
    return S.userPausedHold ? '已按你的暂停停住(点播放器继续即可恢复自动化)' : '';
  }

  /** 判断某次事件是否发生在我们的面板 UI 内。
   *
   *  必须用 composedPath() 而不是简单的 contains():面板用 Shadow DOM,
   *  点击面板内的按钮时事件会被**重定向到 Shadow 宿主**,`contains(ev.target)`
   *  可能判断不出来源。composedPath() 会给出穿透 shadow 边界的完整路径,
   *  是判断"这次点击是不是我们自己 UI 的"的可靠方式。 */
  function isPanelEvent(ev) {
    if (!ev) return false;
    try {
      const path = typeof ev.composedPath === 'function' ? ev.composedPath() : null;
      if (path && path.length) {
        if (!panelEl) return false;
        return path.includes(panelEl);
      }
    } catch { /* 不支持 composedPath 时退化为 contains */ }
    try { return !!(panelEl && ev.target && panelEl.contains(ev.target)); } catch { return false; }
  }

  /** 标记"用户刚刚表达了暂停意图"。
   *
   *  ===== 语义收紧(真实噪音问题换来的)=====
   *  早期版本对页面上**任何**点击都记录一次,于是:
   *    - 点开关按钮、点页面空白、切清晰度……全都被记成"暂停意图";
   *    - 叠加多 frame 各记一份,一次点击能刷出 5 行日志。
   *
   *  这个标记真正要表达的是:**"视频本来在播,是用户把它停下来的"**。
   *  因此现在的判据是:
   *    1. 事件不来自我们的面板(isPanelEvent);
   *    2. 当前视频**正在播放**(paused === false)。
   *  只有"正在播 + 用户点了"才说明用户主动打断 —— 其余情况一律不记。
   *  这样一来,点开关按钮、视频已暂停时的点击都不会产生噪音。
   */
  function markUserPaused(why, ev) {
    if (!S.enabled) return;                        // 已停用:不再记录
    if (isPanelEvent(ev)) return;                  // 我们自己的 UI,不算播放器操作

    /* 关键收敛:只有"视频正在播放"时,用户的点击才可能是在表达暂停意图。
     * 视频已暂停时再点页面,与"暂停意图"无关(可能只是滚动、选中文本)。 */
    const v = S.video;
    if (!v || v.paused || v.ended) return;

    /* 只更新**归因时刻**:它不直接决定"要不要恢复",
     * 而是让紧接着到来的 pause 事件能判断"这是用户干的"。
     * 决定权交给 onPause 里的 userPausedHold —— 那是持久的。 */
    const wasRecent = isUserPauseIntent(Date.now());
    S.userPausedAt = Date.now();

    // 只在状态从"未标记"变为"已标记"时写日志,避免重复点击刷屏
    if (!wasRecent && why) {
      log(`检测到你点了页面(${why})—— 若随后暂停,按"你主动暂停"处理,不会自动恢复`);
    }
  }

  function onPause() {
    const v = S.video;
    if (!v) return;
    log(`pause 事件 (ended=${v.ended}, hidden=${document.hidden})`);
    if (v.ended) { renderPanel(); return; }
    if (!S.enabled) return;              // 已停用:绝不干预用户的任何操作
    if (!ownsPlaylistTurn()) return;

    /* ===== 页面在后台 → 由站点暂停引起,自动持续重试(v2.8)=====
     * v2.7 在这里的做法是"记一次说明就不管了,等回到前台再恢复" ——
     * 结果是用户切走后 **71 分钟一个视频都没播**(而他以为在刷课)。
     * 用户明确要求改成"程序自己继续播下去,不用我回来操作",因此现在:
     *   ① 立刻发起一次恢复(事件驱动,比被节流的定时器快得多);
     *   ② 之后由看门狗与后续的 pause 事件持续重试;
     *   ③ 限流 + 自适应退避(见 canTryHiddenResume / nextHiddenResumeDelay);
     *   ④ 持续超过 1 分钟就发**系统通知**,让用户在别的网页上也能知道。 */
    if (document.hidden) {
      if (!S.hiddenPaused) {
        S.hiddenPaused = true;
        S.hiddenFirstAt = Date.now();
        S.hiddenTries = 0;
        S.hiddenDelay = 0;              // 每段后台暂停都从基准间隔重新开始
        S.hiddenLastProgress = 0;
      }
      tryHiddenResume('后台恢复(站点暂停)');
      renderPanel();
      return;
    }
    S.hiddenPaused = false;

    /* ===== 归因:这次暂停是不是用户干的? =====
     * 判据:视频本来在播 + 用户刚刚点过页面/按过空格(见 markUserPaused)。
     * 命中即置**持久标记**,并且**在这里就返回** —— 不进入后面的自动恢复逻辑。 */
    if (isUserPauseIntent(Date.now())) {
      setUserPauseHold(Date.now());
      renderPanel();
      return;
    }

    /* 持久标记已置 → 什么都不做。
     * 这一条是 v2.6 的关键:以前这里没有它,于是站点或延时回调会把你按下的暂停再抢回去。 */
    if (!canAutoResume(Date.now())) { renderPanel(); return; }

    /* 次数上限:否则站点若频繁暂停会变成无限重试刷屏。
     * 这个计数同时是"站点是否在主动暂停"的证据。 */
    if (S.resumeAttempts >= CONFIG.maxResumeAttempts) {
      if (S.resumeAttempts === CONFIG.maxResumeAttempts) {
        S.resumeAttempts++;   // 只提示一次
        log(`已放弃自动恢复(累计 ${CONFIG.maxResumeAttempts} 次):疑似站点要求页面保持可见`);
        renderPanel();
      }
      return;
    }

    setTimeout(() => {
      // 延迟执行时必须**重新问一遍** —— 期间可能已被停用、或用户接手了
      if (!canAutoResume(Date.now())) return;
      const el = S.video;
      if (el && el.paused && !el.ended) {
        S.resumeAttempts++;
        log(`检测到暂停,尝试恢复(第 ${S.resumeAttempts}/${CONFIG.maxResumeAttempts} 次)`);
        doPlay('恢复暂停');
      }
    }, 800);
    renderPanel();
  }

  /* ==================== 页面可见性变化(v2.7)====================
   * 两件事,都由上面那段真机日志逼出来:
   *   ① 回到前台 → 把"后台暂停"的摊子收了:尝试恢复播放一次
   *      (后台时我们刻意不去跟站点拉锯,所以回到前台必须补上这一下);
   *   ② 回到前台顺手清掉 hiddenPaused 标记,让下一次后台暂停还能记一次日志。
   * 这个监听器是**匿名且只装一次**的,与用户意图监听同样的纪律。 */
  function attachVisibilityListener() {
    if (S.visibilityListenerInstalled) return;   // 永不复位:只装一次
    S.visibilityListenerInstalled = true;
    try {
      document.addEventListener('visibilitychange', () => {
        if (!S.enabled) return;
        if (document.hidden) return;
        /* 回到前台:后台暂停这一段结束,记一行小结(便于核对后台到底播了多少) */
        if (S.hiddenPaused) {
          const mins = Math.round((Date.now() - (S.hiddenFirstAt || Date.now())) / 60000);
          log(`页面已回到前台 —— 后台期间自动恢复尝试了 ${S.hiddenTries || 0} 次,` +
              `持续约 ${mins} 分钟`);
          S.hiddenPaused = false;
          S.hiddenFirstAt = 0;
          S.hiddenTries = 0;
          S.hiddenDelay = 0;
          S.hiddenNotifyCount = 0;
        }
        /* 回到前台:如果视频停着,补一次恢复 */
        const v = S.video;
        if (!v || !v.paused || v.ended) return;
        if (!canAutoResume(Date.now())) return;
        log('页面已回到前台 —— 尝试恢复播放');
        doPlay('回到前台');
        /* 刷新卡死检测的计时基准(v2.9)。
         * 否则看门狗紧接着就会算"已经卡了 50 秒"再 try() 一次 ——
         * 同一秒里两个 play() 并发,日志也重复(真机日志里见过)。 */
        S.lastTime = v.currentTime;
        S.lastTick = Date.now();
        renderPanel();
      });
    } catch { /* 忽略 */ }
  }

  /* ==================== 后台自动恢复播放(v2.8)====================
   * 用户要求:"遇到课程页在后台、超星已暂停播放时,程序自己继续开始播放,
   *            不需要我再回到网页或自己点开始。"
   *
   * 为什么这件事**值得**做(而不是像 v2.7 那样等回到前台):
   * 真机日志显示,每次成功恢复能真正播放约 10 秒才被站点再次暂停;
   * 而 `pause` 事件是事件驱动的 —— 后台标签页里定时器被节流到 1 分钟一次,
   * 但媒体事件照常派发。所以"一被暂停就立刻重试"能把恢复延迟从一分钟压到几秒。
   *
   * 三条纪律:
   *   ① **限流**:两次尝试至少间隔 hiddenResumeBaseMs(默认 2 秒),
   *      否则会出现 play→pause→play 的高频空转(烧 CPU、日志爆掉、还可能被判定为异常行为);
   *   ② **自适应退避**:上一次重试如果没换来任何进度,间隔就按 1.5 倍放大(上限 15 秒);
   *      一旦真的播起来了又回到基准 —— 努力用在有效的地方;
   *   ③ **只重试,不伪造**:这里做的仍然只是"让视频真的播起来",
   *      站点自己的计时与上报照常工作,我们不碰任何上报接口(合规红线)。
   */

  /** 计算并记录"下一次重试的间隔"(毫秒)。
   *
   *  语义(踩过一次坑后定稿):传进来的是**上一次尝试有没有带来进展**。
   *  第一次调用时还没有任何记录 → 一律返回基准间隔,**不放大** ——
   *  早先的写法把"当前间隔"和"下一次间隔"混在一起,首次调用就乘了一次倍数,
   *  白白把第一次重试推迟了 1.5 倍(测试抓到)。
   *  之后:有进展 → 回到基准;没进展 → **翻倍**(上限 hiddenResumeMaxMs)。
   *  翻倍而不是 1.5 倍:站点完全不给播的时候要尽快退到上限,别白烧 CPU。 */
  function nextHiddenResumeDelay(progressed) {
    const base = CONFIG.hiddenResumeBaseMs;
    const max = CONFIG.hiddenResumeMaxMs;
    const cur = Number(S.hiddenDelay) || 0;
    if (cur <= 0) {                      // 首次:基准,不放大
      S.hiddenDelay = base;
      return base;
    }
    const next = progressed ? base : Math.min(max, Math.round(cur * CONFIG.hiddenResumeBackoff));
    S.hiddenDelay = next;
    return next;
  }

  /** 现在允许对"后台暂停"再试一次吗?(限流闸门 —— 唯一入口,别再各写一遍) */
  function canTryHiddenResume(now) {
    if (!S.enabled) return false;
    if (!CONFIG.hiddenResume) return false;
    if (!S.hiddenPaused) return false;
    if (!S.video || S.video.ended) return false;
    if (!S.video.paused) return false;                 // 已经在播,不用管
    if (S.userPausedHold) return false;                // 你自己按的暂停优先
    const wait = Number(S.hiddenDelay) > 0 ? Number(S.hiddenDelay) : CONFIG.hiddenResumeBaseMs;
    return (now - (Number(S.hiddenLastTryAt) || 0)) >= wait;
  }

  /** 后台暂停持续太久 → 发一条**系统通知**(用户在别的网页上也能看到)。
   *  这是 v2.7 漏掉的关键一环:上次用户白等了 71 分钟,因为面板与日志都在后台看不到。 */
  function maybeNotifyHiddenPause(now) {
    const startedAt = Number(S.hiddenFirstAt) || now;
    if (now - startedAt < CONFIG.hiddenNotifyAfterMs) return;
    if (S.hiddenNotifyCount >= CONFIG.hiddenNotifyMax) return;
    if (now - (Number(S.hiddenNotifiedAt) || 0) < CONFIG.hiddenNotifyEveryMs) return;
    S.hiddenNotifiedAt = now;
    S.hiddenNotifyCount++;
    const mins = Math.round((now - startedAt) / 60000);
    notify('课程页在后台,超星已暂停播放',
      `已持续 ${mins} 分钟。程序正在自动重试恢复(无需你操作)。` +
      `想彻底避免:把这个课程页拖成**独立窗口**放在旁边(不要最小化),超星就不会暂停。`);
  }

  /** 执行一次后台恢复尝试。返回是否真的发起了 play()。 */
  function tryHiddenResume(why) {
    const now = Date.now();
    if (!canTryHiddenResume(now) || !ownsPlaylistTurn()) return false;
    const v = S.video;
    const before = v.currentTime;
    S.hiddenLastTryAt = now;
    S.hiddenTries = (Number(S.hiddenTries) || 0) + 1;

    /* 判断"上一次重试有没有用":进度动了多少。第一次没有基准,按无进展处理。 */
    const progressed = Number.isFinite(S.hiddenLastProgress) && S.hiddenLastProgress > 0 &&
                       before > S.hiddenLastProgress + 0.5;
    S.hiddenLastProgress = before;
    const delay = nextHiddenResumeDelay(progressed);

    if (S.hiddenTries === 1) {
      log('页面在后台,站点暂停了播放 —— 程序将自动持续重试恢复(无需你操作)');
      log('  想彻底避免:把这个课程页拖成独立窗口放在旁边(不要最小化),超星就不会暂停');
    } else if (S.hiddenTries % CONFIG.hiddenResumeLogEvery === 0) {
      log(`后台自动恢复:已重试 ${S.hiddenTries} 次,` +
          `当前间隔 ${Math.round(delay / 1000)}s(有进展就加快,没进展就放慢)`);
    }

    applyRate('后台恢复前复核');
    doPlay(why || '后台恢复');
    maybeNotifyHiddenPause(now);
    renderPanel();
    return true;
  }

  /** 申请一个 Web Lock —— 用来降低浏览器对后台标签页的定时器节流。
   *
   *  为什么:Chrome 对隐藏标签页有"密集节流"(隐藏约 5 分钟后,定时器最多每分钟唤醒一次),
   *  而**持有 Web Lock 的页面属于豁免对象**。我们的看门狗与推进检查都靠定时器,
   *  拿到豁免后后台的响应会快很多(重试也更及时)。
   *
   *  诚实说明:**这是"可能有效"的优化,不是保证** —— 浏览器策略会变。
   *  因此它只影响"快慢",不影响正确性:拿不到 Lock 就退化成"靠 pause 事件重试",
   *  逻辑照样成立。日志里会写明是否申请成功,便于真机核对。 */
  function holdBackgroundWebLock() {
    if (S.webLockHeld) return;
    try {
      if (typeof navigator === 'undefined' || !navigator.locks || !navigator.locks.request) {
        log('浏览器不支持 Web Lock —— 后台恢复将依赖媒体事件(仍然有效,但节奏取决于站点暂停频率)');
        return;
      }
      S.webLockHeld = true;
      navigator.locks.request('dsh-autoplay-background', () =>
        new Promise((resolve) => { S.webLockRelease = resolve; }))
        .then(() => { S.webLockHeld = false; })
        .catch(() => { S.webLockHeld = false; });
      log('已申请 Web Lock:降低浏览器对后台标签页的定时器节流(让后台恢复更及时)');
    } catch { /* 忽略:没有它也能工作 */ }
  }

  /** 释放 Web Lock(停用程序时调用,别一直占着)。 */
  function releaseBackgroundWebLock() {
    try {
      if (S.webLockRelease) { S.webLockRelease(); S.webLockRelease = null; }
      S.webLockHeld = false;
    } catch { /* 忽略 */ }
  }

  /* ==================== 启动看门狗:确保真的播起来 ====================
   * 真机联调暴露的 bug:遇到"已看完"的视频时,绑定成功、倍速也设上了,
   * 但 duration=NaN、currentTime=0,视频从未开始播放 —— 既不播也不跳过。
   *
   * 原因是 bind() 里只调用了一次 play() 就当作成功了,从未校验结果。
   * (倍速那部分我做到了"写后校验",播放这部分漏了 —— 同一个纪律要用两遍。)
   *
   * 现在的策略是分级尝试,每一级都验证是否真的开始播放:
   *   1. video.play()
   *   2. 点击播放器里的播放按钮(处理"需要用户手势/站点拦截自动播放"的情况)
   *   3. 仍不行 → 判定为空视频/不可播,标记 BLOCKED 并给出诊断
   */
  function ensureStarted() {
    const v = S.video;
    if (!v) return;
    if (!S.enabled) return;          // 已停用:绝不自动起播(用户可能故意暂停)

    /* ===== 用户手动暂停 → 绝不自动起播(v2.6 补上的关键闸门)=====
     * 真机日志实锤:用户暂停后,日志写着"不再自动恢复",可视频在几秒内又走完了剩下的时长 ——
     * 因为**看门狗每秒调用的这个函数压根不看用户暂停标记**,发现暂停就 doPlay(),
     * 于是用户的暂停在 1 秒内被抢回去。
     * 现在统一走 canAutoResume():停用 / 用户持久暂停 / 归因窗口内,一律不自动起播。 */
    if (!canAutoResume(Date.now())) return;

    /* 曾经这里还有 `|| S.advanceDone` 的短路,是个逻辑错误:
     * advanceDone 表达的是"本节点的推进流程已结束"(用于防止无限跳集),
     * 与"视频要不要播放"无关。把它当成起播闸门会导致:
     * 停用期间用户手动暂停 → 重新开启 → advanceDone 仍为 true → 永不恢复播放。
     * 真正该管的只有 S.enabled(以及上面那两条"用户在按暂停")。 */
    if (v.ended) return;             // 已播完的节点交给推进流程处理

    // 已经播起来了 → 清空计数
    if (!v.paused && v.currentTime > 0) {
      /* v2.7:这条日志原来写在 `if (S.startAttempts > 0)` 里,而那条件**永远不成立** ——
       * 视频真的播起来时 onPlaying 事件会先把 startAttempts 清零,
       * 等看门狗下一个 tick 跑到这里,条件已经是假(真机日志里从来没有这一行)。
       * 结果"视频到底播起来了没有"这个最基本的问题,日志回答不了。
       * 现在改为:由 onPlaying 负责记"已开始播放",这里只负责收尾。 */
      S.startAttempts = 0;
      return;
    }

    // duration 为 NaN 且 readyState=0:这个元素还没有源,再点也没用
    if (v.readyState === 0 && !Number.isFinite(v.duration)) {
      S.noSourceTicks = (S.noSourceTicks || 0) + 1;
      /* 给它约 10 秒的机会去加载源。
       * 依据:真机日志显示 duration 在播放过程中才从 NaN 变成 11:34,
       * 说明源是延迟加载的,不能过早判定为"不可播"。 */
      if (S.noSourceTicks > 10) {
        S.state = 'BLOCKED';
        log(`视频元素持续无可播放源(readyState=0, duration=NaN, src=${(v.currentSrc || v.src || '空').slice(0, 40)})`);
        log('  可能原因:该节点需先手动点击播放器,或站点尚未初始化播放器');
        renderPanel();
        return;
      }
    } else {
      S.noSourceTicks = 0;
    }

    if (S.startAttempts >= CONFIG.maxStartAttempts) {
      if (S.startAttempts === CONFIG.maxStartAttempts) {
        S.startAttempts++;
        S.state = 'BLOCKED';
        log(`尝试 ${CONFIG.maxStartAttempts} 次仍未开始播放,停止重试`);
        log('  请手动点击一次播放器,若手动可播则说明站点要求用户手势');
        renderPanel();
      }
      return;
    }

    S.startAttempts++;
    if (S.startAttempts === 1) {
      log('检测到视频未开始播放,尝试自动起播');
    } else if (S.startAttempts === 3) {
      log('play() 无效,尝试点击播放器播放按钮');
      clickPlayerPlayButton();
    }

    applyRate('起播前复核');
    doPlay('启动看门狗');
  }

  /** 点击播放器里的播放按钮/遮罩。覆盖 video.js 的大播放按钮与常见容器。 */
  function clickPlayerPlayButton() {
    const candidates = [
      '.vjs-big-play-button',
      '.vjs-play-control',
      '.vjs-play-control .vjs-icon-placeholder',
      '.vjs-poster',
      '.prism-big-play-btn',
      '.play-btn',
      '.playButton',
    ];
    for (const sel of candidates) {
      const el = document.querySelector(sel);
      if (!el) continue;
      if (!isVisibleEl(el)) continue;
      try {
        el.click();
        log(`已点击播放控件: ${sel}`);
        return true;
      } catch (e) {
        log(`点击 ${sel} 失败: ${e && e.message}`);
      }
    }
    // 兜底:点击视频元素自身(很多播放器把点击事件绑在 video 或容器上)
    const v = S.video;
    if (v) {
      try {
        (v.parentElement || v).click();
        log('已点击视频容器');
        return true;
      } catch { /* 忽略 */ }
    }
    log('未找到可点击的播放控件');
    return false;
  }

  /* ==================== "已看完"检测与跳过 ====================
   * 需求:遇到以前已经看完的视频,直接跳过,不要从头再播一遍。
   *
   * ===== 真机联调的关键事实(2026-09 实测)=====
   * 站点对"已看完"的视频**会把播放进度重置为 0 并从头播放** ——
   * 实测面板:时长 9:59 / 进度 0:37 / 暂停 false / ended false。
   * 结论:**"是否已看完"这个信息不在播放器里,只在站点的章节树里。**
   * 因此位置判据(信号 A)对这种课程永远不可能命中,只能作为次要判据,
   * 用于"播放中途中断、站点保留了进度"的情况。
   * 真正的主力判据是信号 B:读站点自己的"已完成"标记。
   *
   * ===== 两个信号 =====
   *   信号 A(次要):播放器位置 currentTime/duration 接近 1。
   *      适用于站点保留进度的课程;对"重置为 0"的课程无效(已实测)。
   *   信号 B(主力):站点章节树里的"已完成"标记。
   *      与用户眼睛看到的是同一份信息,符合"尊重站点记录"的合规原则。
   *
   * ===== 三重防护(这个功能判错的后果是自动疯狂翻页)=====
   *   防护 1:位置判据要求 duration 已知且 > 10 秒,避免 NaN 与短视频误判。
   *   防护 2:连续跳过超过 maxConsecutiveSkips 即熔断停止 —— 最坏只是翻十几页。
   *   防护 3:每次跳过都记录**依据哪个信号**,误判时可直接从日志定位。
   */
  function detectCompleted(v) {
    if (!v) return null;

    /* 先定位当前课在章节树里的行。
     * 这是本节所有判据的**前置条件** —— 定位不到就一律不跳过。
     * 原因:早期版本允许"位置判据"在定位失败时独立触发跳过,
     * 万一 duration/currentTime 恰好异常(例如站点保留了旧进度),
     * 就会无凭无据地跳到下一集。宁可播,不可误跳。 */
    const cur = isCurrentLessonCompleted();
    S.lastCompletionCheck = cur;

    // ---- 信号 B(主力):站点标记,精确到"当前这节课" ----
    if (cur.done) {
      return { reason: `当前课已完成 (${cur.evidence})` };
    }

    // 定位不到行时,不再采信位置判据
    if (cur.how === 'no-row') return null;

    // ---- 信号 A(次要):播放器位置 ----
    // 仅在已确认"当前是哪一节课"的前提下启用,且要求进度极其接近末尾。
    const dur = v.duration;
    if (playlistFrames().length < 2 && Number.isFinite(dur) && dur > 10) {
      const at = v.currentTime / dur;
      if (at >= CONFIG.skipMinPosition) {
        return { reason: `播放位置已在末尾 (${fmt(v.currentTime)}/${fmt(dur)}, ${Math.round(at * 100)}%)` };
      }
    }

    return null;
  }

  /** 诊断:说明"为什么没跳过",让用户知道不是功能坏了。
   *  必须引用**真实的判定依据**,不能写死文案 —— 早期版本这里硬编码了
   *  "未在章节树里找到已完成字样",而实际依据是"当前行有待完成任务点",
   *  两者完全不同,会把人带偏。 */
  function explainNoSkip(v) {
    if (S.explainedNoSkip) return;
    S.explainedNoSkip = true;

    const info = S.lastCompletionCheck;
    log('未判定为"已看完",按正常课程播放。依据:');

    if (info) {
      log(`  · 判定结果: ${info.how}`);
      log(`  · 详细依据: ${info.evidence}`);
      switch (info.how) {
        case 'pending-tasks':
          log('  → 该课程仍有待完成任务点,属于未学完,应当正常播放');
          break;
        case 'no-marker':
          log('  → 当前课程行没有完成标记,属于未学完');
          break;
        case 'conflict':
          log('  → 数据冲突(有完成图标但仍有任务点),按"宁可播不误跳"处理');
          break;
        case 'no-row':
          log('  → 无法定位当前课在章节树里的行(chapterId 匹配失败或章节树未加载)');
          log('    若该课确实已看完,请把这一行反馈给开发者');
          break;
        default:
          break;
      }
    } else {
      log('  · 尚未取得判定依据(章节树可能还没加载完成)');
    }

    if (Number.isFinite(v.duration)) {
      log(`  · 位置判据:进度 ${Math.round((v.currentTime / v.duration) * 100)}%`);
      log('    注:实测站点对已看完的视频会把进度重置为 0,因此位置判据基本无效,仅供参考');
    }
  }

  /* ==================== 定位"当前课"在章节树里的那一行 ====================
   * 真机实测(2026-09)确定的匹配键:
   *
   *   播放器所属学生页 URL : .../studentstudy?chapterId=<objectId>&...
   *   章节行               : div#cur<objectId>.posCatalog_select
   *                          → chapterId 与行 id 的 "cur<id>" 完全对应
   *
   * 注:上面的 <objectId> 是**占位符** —— 真实课程的对象 id 属于个人课程信息,
   * 不进仓库(见 .gitignore 的说明)。排查时用你自己课程页里的实际数字即可。
   *
   * 注意:播放器 frame 自己的 URL 里那个 knowledgeid 是
   * **章节卡片**的 id,与行 id 对不上 —— 早期版本就是因此匹配失败。
   * 正确的键在上层学生页的 chapterId。
   *
   * 备用判据(实测可靠性次之,但可交叉验证):
   *   - 站点自己的当前行标记 .posCatalog_active(实测全页仅 1 个)
   *   - 反向判据:未完成的课带 input.jobUnfinishCount / span.catalog_points_yi
   */
  function findCurrentRow() {
    const scopes = [{ w: window, where: 'self' }];
    FRAME_CHAIN.slice(1).forEach((w, i) => {
      scopes.push({ w, where: i === 0 ? 'parent' : 'anc' + (i + 1) });
    });

    // ---- 判据 1:用各层的 chapterId 去匹配行 id ----
    for (const { w, where } of scopes) {
      let chapterId = null;
      try {
        chapterId = new URLSearchParams(w.location.search).get('chapterId');
      } catch { chapterId = null; }
      if (!chapterId) continue;

      let doc = null;
      try { doc = w.document; } catch { continue; }
      let row = null;
      try { row = doc.getElementById('cur' + chapterId); } catch { row = null; }
      if (row) return { row, where, rowId: 'cur' + chapterId, matchedBy: 'chapterId' };
    }

    // ---- 判据 2:站点自己的当前行标记 ----
    for (const { w, where } of scopes) {
      let doc = null;
      try { doc = w.document; } catch { continue; }
      let row = null;
      try { row = doc.querySelector('.posCatalog_select.posCatalog_active'); } catch { row = null; }
      if (row) return { row, where, rowId: row.id || '(无 id)', matchedBy: 'active-class' };
    }

    return null;
  }

  /** 当前这节课是否已完成。
   *  返回 { done, how, evidence } —— how 说明依据,便于日志与排障。 */
  function isCurrentLessonCompleted() {
    const found = findCurrentRow();
    if (!found) return { done: false, how: 'no-row', evidence: '未能定位当前课在章节树里的行' };

    const row = found.row;

    // 正向判据:完成图标
    let hasIcon = false;
    try { hasIcon = !!row.querySelector('.icon_Completed'); } catch { hasIcon = false; }

    // 反向判据:待完成任务点(有任务点 = 未完成)
    let pending = 0;
    try {
      const inp = row.querySelector('.jobUnfinishCount');
      pending = inp ? Number(inp.value || inp.getAttribute?.('value') || 0) : 0;
    } catch { pending = 0; }

    /* 证据串里带上**章节标题**(v2.7)。
     * 真实痛点:日志里只有 `行=cur1216092047` 这种内部编号,用户看到"又在连跳"时
     * 完全没法判断"跳的到底是哪一节、该不该跳" —— 已经两次被这个困扰。
     * 标题就在行内的 .posCatalog_name 上(站点自己的入口元素),取一下即可。 */
    const rowTitle = (() => {
      try {
        const el = row.querySelector('.posCatalog_name');
        const t = el && el.textContent ? String(el.textContent).replace(/\s+/g, ' ').trim() : '';
        return t ? '《' + t.slice(0, 40) + '》' : '';
      } catch { return ''; }
    })();
    const base = `行=${found.rowId}${rowTitle} 依据=${found.matchedBy} 层=${found.where}`;

    if (hasIcon && !pending) {
      return { done: true, how: 'icon', evidence: `${base} 有 .icon_Completed 且无待完成任务点` };
    }
    if (hasIcon && pending) {
      // 两个判据冲突:以"有任务点"为准(宁可播也不误跳)
      return { done: false, how: 'conflict', evidence: `${base} 有完成图标但仍有 ${pending} 个待完成任务点` };
    }
    return {
      done: false,
      how: pending ? 'pending-tasks' : 'no-marker',
      evidence: `${base} ${pending ? `有 ${pending} 个待完成任务点` : '无完成图标'}`,
    };
  }

  /** 在自身与祖先 frame 里查找"已完成"标记(仅用于诊断展示,不再驱动跳过)。 */
  function findCompletionMarker() {
    const TEXT_RE = /^(已完成|已学完|已观看|已看完)$/;
    const scopes = [{ w: window, where: 'self' }];
    FRAME_CHAIN.slice(1).forEach((w, i) => {
      scopes.push({ w, where: i === 0 ? 'parent' : 'anc' + (i + 1) });
    });

    for (const { w, where } of scopes) {
      let doc = null;
      try { doc = w.document; } catch { continue; }          // 跨域跳过
      if (!doc) continue;

      // 通道 1(首选):限定在章节行内的图标类名
      let rows = [];
      try { rows = Array.from(doc.querySelectorAll('.posCatalog_select')); } catch { rows = []; }
      for (const row of rows) {
        let icon = null;
        try { icon = row.querySelector('.icon_Completed'); } catch { icon = null; }
        if (icon) {
          return {
            where,
            kind: 'icon',
            text: normTextOf(row).slice(0, 40),
            node: icon,
          };
        }
      }

      // 通道 2(兜底):章节行里的"已完成"文本(应对站点改版把图标换成文字)
      for (const row of rows) {
        const t = normTextOf(row);
        if (TEXT_RE.test(t.replace(/^[\d.\s]+/, '').replace(/\s+/g, ''))) {
          return { where, kind: 'text', text: t.slice(0, 40), node: row };
        }
      }
    }
    return null;
  }

  /** 归一化元素文本(折叠空白)。 */
  function normTextOf(el) {
    if (!el) return '';
    return String(el.textContent || '').replace(/[\s\u00a0]+/g, ' ').trim();
  }

  /** 当前播放节点的标识(用于日志与将来的精确匹配)。 */
  function currentLessonId() {
    try {
      const p = new URLSearchParams(location.search);
      return p.get('knowledgeid') || p.get('chapterId') || p.get('objectid') || '(未知)';
    } catch { return '(解析失败)'; }
  }

  /** 跳过当前"已看完"的节点:直接推进下一节,不播放。 */
  function skipCompleted(reason) {
    if (S.advanceDone || S.advanceScheduled) return false;

    /* ===== 安全闸门 =====
     * skipVerified 表示"已能精确判断当前这节课是否完成"。
     * 精确匹配键(上层学生页 URL 的 chapterId ↔ 章节行 id="cur<chapterId>")
     * 已由 tools/probe-catalog-match.js 实测确定,因此这里打开。
     *
     * 之所以保留这个闸门的代码而不是删掉:如果将来站点改版导致匹配失效,
     * findCurrentRow() 会返回 null,isCurrentLessonCompleted() 会返回
     * done:false(而不是乱猜),跳过自然停止 —— 这是"失败即不动作"的安全设计。 */
    if (!S.skipVerified) {
      if (!S.skipBlockedNotified) {
        S.skipBlockedNotified = true;
        log('检测到已完成标记,但跳过功能处于安全闸门关闭状态:');
        log('  ' + reason);
        renderPanel();
      }
      return false;
    }

    S.consecutiveSkips++;
    if (S.consecutiveSkips > CONFIG.maxConsecutiveSkips) {
      S.state = 'BLOCKED';
      log(`连续跳过 ${S.consecutiveSkips} 个节点,已熔断停止(疑似判据误判)`);
      log('  如需继续,请手动点一次下一节;若确认判据有误请反馈');
      renderPanel();
      return false;
    }

    S.skips++;
    S.advanceDone = true;               // 本节点的处理到此为止
    log(`跳过已看完的节点(第 ${S.skips} 次): ${reason}`);
    log(`  节点键=${currentNodeKey()}`);

    // 用一个短延时再推进,避免与站点自身的"自动跳转"抢时序
    setTimeout(() => advanceToNext(true, 'completed'), CONFIG.guardWaitMs);
    return true;
  }

  /* ==================== 看门狗 ==================== */
  function startWatchdog() {
    clearInterval(S.watchdog);
    const v = S.video;
    S.watchdogVideo = v;             // 记录看守对象,便于诊断重复启动
    S.lastTime = v ? v.currentTime : 0;
    S.lastTick = Date.now();

    S.watchdog = setInterval(() => {
      // 停用后必须立即停止一切自动行为(setInterval 可能在被清掉前已入队)
      if (!S.enabled) return;
      const el = S.video;
      if (!el) return;
      S.duration = el.duration;

      /* ===== 检测"页面被浏览器冻结"(v2.10)=====
       * 真机日志里出现过 10.5 分钟的完全空白:没有 pause、没有恢复、连心跳都停了
       * (诊断串显示 `心跳=633s前`,633 秒正好等于那段空白)。
       * 那是 Chrome 的后台节能 —— 标签页隐藏约 5 分钟且"不发声"就被冻结,
       * 冻结期间定时器与事件全部暂停、视频也不再解码:
       * **那段时间里任何重试都不可能生效**,而用户只看到"白等了十分钟"。
       *
       * 这里做两件事:① 把它说出来(日志 + 系统通知),别再让用户对着一段空白日志猜;
       * ② 冻结结束的瞬间把各种计时基准刷新,免得紧接着误报"卡死 600 秒"。 */
      const nowTs = Date.now();
      const gap = S.lastWatchAt ? nowTs - S.lastWatchAt : 0;
      S.lastWatchAt = nowTs;
      if (gap >= CONFIG.freezeDetectMs) {
        const mins = Math.round(gap / 60000);
        if (nowTs - (S.freezeLoggedAt || 0) > 60000) {   // 同一段冻结只报一次
          S.freezeLoggedAt = nowTs;
          log(`⚠ 页面被浏览器冻结了约 ${mins} 分钟(后台节能机制)—— 期间不播放、也无法恢复`);
          log('  想彻底避免:把这个课程页拖成独立窗口放在旁边(不要最小化)');
          notify('课程页被浏览器冻结了',
            `约 ${mins} 分钟内无法播放也无法恢复(浏览器后台节能)。` +
            `建议把这个课程页拖成独立窗口、不要最小化。`);
        }
        S.lastTick = nowTs;
        S.lastTime = el.currentTime;
        S.hiddenLastTryAt = 0;      // 允许立刻恢复一次
        S.hiddenDelay = 0;
      }

      /* 定期刷新"本标签页此刻有视频"的心跳(见 noteVideoBeat)。
       * 播放器 frame 里那几层子 frame 看不到 <video>,只能靠这个心跳知道
       * "当前节点是视频节点,不要去点下一节"。 */
      noteVideoBeat('看门狗');
      if (!ownsPlaylistTurn()) return;
      if (S.state === 'WAITING_VIDEO' && !el.paused && !el.ended) onPlaying();

      /* 跳过"已看完"的复查。
       * 时序原因:bind() 那一刻 duration 往往还是 NaN(真机实测),
       * 而位置判据需要 duration 已知。因此每秒复查,一旦元数据到位且
       * 播放位置已在末尾,就立刻跳过而不是继续从头播。
       * 只在"尚未开始真正播放"时才复查(currentTime 很小),避免误杀正在播的视频。 */
      if (CONFIG.skipCompleted && !S.advanceDone && !S.advanceScheduled && el.currentTime < 5) {
        const done = detectCompleted(el);
        if (done) {
          S.state = 'SKIPPED';
          log(`判定为已看完 → 跳过: ${done.reason}`);
          renderPanel();
          skipCompleted(done.reason);
          return;
        }
        // 位置判据拿不到时,说明一次原因(只说明一次,不刷屏)
        if (el.currentTime >= 3) explainNoSkip(el);
      }

      /* 后台自动恢复(v2.8):看门狗是**第二道**重试来源。
       * 第一道是 pause 事件(快),但后台标签页的定时器会被节流到 1 分钟一次,
       * 所以这里主要是兜底;真正的响应速度靠事件那一条。
       * 注意顺序:必须在 ensureStarted 之前 —— 后台场景下 ensureStarted 会因为
       * "视频在暂停"而反复计数重试,让 canTryHiddenResume 统一管节奏更清楚。 */
      if (S.hiddenPaused) tryHiddenResume('后台恢复(看门狗)');

      // 确保真的开始播放(修掉"已看完视频不播"的 bug)
      ensureStarted();

      if (!el.paused && !el.ended) {
        if (el.currentTime === S.lastTime) {
          const stuckFor = Date.now() - S.lastTick;
          if (stuckFor > CONFIG.stallThresholdMs) {
            S.stalls++;
            S.state = 'RECOVERING';
            log(`卡死 ${Math.round(stuckFor / 1000)}s,尝试恢复(第 ${S.stalls} 次)`);
            if (S.stalls > CONFIG.maxStalls) {
              /* v2.8:后台暂停场景下**不要**标 BLOCKED ——
               * 那种情况已经由 tryHiddenResume 按自己的限流+退避节奏接管,
               * 标成 BLOCKED 反而会挡住别的流程(比如面板状态、非视频跳过判定)。
               * 只有"前台真的卡住"才值得停下来报警。 */
              if (S.hiddenPaused) {
                log('  页面在后台:不再走卡死恢复,改由后台自动恢复接管');
              } else {
                S.state = 'BLOCKED';
                log(`连续卡死超过 ${CONFIG.maxStalls} 次,停止恢复`);
              }
            } else {
              doPlay('卡死恢复');
              S.lastTick = Date.now();
            }
          }
        } else {
          S.lastTime = el.currentTime;
          S.lastTick = Date.now();
          if (S.state === 'RECOVERING') S.state = 'PLAYING';
          /* v2.8:卡死计数**只在进度真的推进时**清零。
           * 原来的写法是"onPlaying 事件清零" —— 而我们的 play() 每次都能让
           * playing 事件短暂触发(哪怕站点毫秒后又暂停),于是计数被反复清零,
           * 真机日志里永远是"(第 1 次)",上限保护也永远不触发。
           * 教训:计数器的清零条件必须与它的语义一致 ——
           * "连续卡死"的语义是"一直没有播放进展",那就该按"有没有进展"来清零。 */
          if (S.stalls > 0) S.stalls = 0;
        }
      } else {
        // 暂停状态不判定卡死,但刷新计时基准
        S.lastTime = el.currentTime;
        S.lastTick = Date.now();
      }

      // 倍速漂移静默复核
      if (S.appliedRate !== null && el.playbackRate !== S.appliedRate) {
        log(`倍速漂移: ${el.playbackRate}x → 复核`);
        applyRate('漂移复核');
      }

      /* 静音漂移复核:面板上的选择是唯一真值来源。
       * 只记一次日志(否则每秒一条会把日志刷满),恢复后自动重新武装。 */
      if (S.muteChoice !== null && el.muted !== S.muteChoice) {
        if (!S.muteDriftLogged) {
          S.muteDriftLogged = true;
          log(`静音状态被改成 muted=${el.muted},按你的选择改回 muted=${S.muteChoice}`);
        }
        applyMute('漂移复核');
      } else if (S.muteDriftLogged && el.muted === S.muteChoice) {
        S.muteDriftLogged = false;
      }

      // 兜底:视频已到末尾但 ended 没触发(某些流媒体时长不准)。
      // advanceScheduled/advanceDone 闸门保证这里不会每秒重复触发。
      if (Number.isFinite(el.duration) && el.duration > 0 &&
          el.currentTime >= el.duration - 0.5 && el.paused && !S.advanceScheduled && !S.advanceDone) {
        scheduleAdvance(el.currentTime);
      }

      renderPanel();
    }, 1000);
  }

  /* ==================== 用户开关 ====================
   * 设计要点:
   *   1. 默认**关闭**。打开学习通页面只是打开页面,不应被自动接管播放。
   *   2. 状态持久化到 chrome.storage.local,一次开启后跨页面、跨刷新都生效
   *      —— 否则每翻一页都要重新点一次开关,那等于没做开关。
   *   3. 关闭时必须真的"停手":清定时器、解绑事件、不再改倍速。
   *      只把按钮变成"已停用"而定时器还在跑,等于假关闭。
   */
  const STORAGE_KEY_ENABLED = 'autoplayEnabled';
  const STORAGE_KEY_RATE = 'userRate';
  const STORAGE_KEY_PANEL_POS = 'panelPos';
  /* 静音选择。存的是 true / false;键不存在 = 从未选择(程序不干预)。
   * 故意**不**给默认值 —— 见 applyMute 上方那段关于三态的说明。 */
  const STORAGE_KEY_MUTE = 'muteChoice';

  /** 读取持久化的开关、用户选择的倍速、静音选择与面板位置。 */
  function loadSettings() {
    return new Promise((resolve) => {
      try {
        if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) {
          resolve({});
          return;
        }
        chrome.storage.local.get(
          [STORAGE_KEY_ENABLED, STORAGE_KEY_RATE, STORAGE_KEY_MUTE, STORAGE_KEY_PANEL_POS,
           'panelView', 'panelSize', 'panelAlpha', 'logOpen', 'detailOpen'],
          (v) => {
            // 读取出错(扩展被重载等)时按默认值处理,不能让整个脚本卡住
            if (chrome.runtime && chrome.runtime.lastError) { resolve({}); return; }
            resolve(v || {});
          }
        );
      } catch {
        resolve({});
      }
    });
  }

  function savePanelPos(pos) {
    try {
      if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
        chrome.storage.local.set({ [STORAGE_KEY_PANEL_POS]: pos });
      }
    } catch { /* 存储不可用时仅本次会话生效 */ }
  }

  /* ==================== 倍速选择器 ====================
   * 需求:用户自己选择当前视频可用的倍速。
   *
   * 设计要点:
   *   1. 选项**只列出播放器真实支持的档位**(真机实测 [0.5,1,1.25,1.5,2]),
   *      再按策略上限过滤 —— 不凭空造出播放器不接受的档位。
   *      这是"绝不写超范围值"那条纪律在 UI 层的体现:
   *      video.js 对超范围值会静默回落到 1x,选了个不存在的档位会让人莫名其妙。
   *   2. 选择结果持久化,切集/刷新后继续用。
   *   3. 选项里用"当前值"标记实际生效的倍速,便于发现设定未生效的情况。
   */
  function availableRates() {
    let rates = [];
    try { rates = readRates(); } catch { rates = []; }
    if (!rates.length) rates = [0.5, 1, 1.25, 1.5, 2];   // 真机默认档位
    return rates.filter((r) => r > 0 && r <= CONFIG.rateCeiling).sort((a, b) => a - b);
  }

  /** 刷新下拉框选项与选中值。 */
  function refreshRateSelect() {
    if (!panelEl) return;
    const sel = panelEl.shadowRoot.getElementById('rate');
    if (!sel) return;

    const rates = availableRates();
    const desired = S.userRate ?? S.targetRate;
    const signature = rates.join(',') + '|' + desired + '|' + String(S.appliedRate);
    if (S.rateSelectSig === signature) return;     // 内容没变就不重建,避免打断用户操作
    S.rateSelectSig = signature;

    sel.innerHTML = rates.map((r) =>
      `<option value="${r}"${Math.abs(r - desired) < 1e-6 ? ' selected' : ''}>${r}x${Math.abs(r - (S.appliedRate ?? -1)) < 1e-6 ? ' ●' : ''}</option>`
    ).join('');

    const open = rates.map((r) => r + 'x').join(' / ');
    sel.title = `选择倍速\n本播放器支持的档位:${open}\n` +
      `(受策略上限 ${CONFIG.rateCeiling}x 限制;超出播放器档位的值会被 video.js 静默回落到 1x,故不提供)\n` +
      `● 表示当前实际生效的档位`;
  }

  /** 用户在下拉框里选择了某个档位。 */
  function setUserRate(rate) {
    const rates = availableRates();
    if (!rates.includes(rate)) {
      log(`忽略无效倍速 ${rate}x(不在支持档位 ${rates.join('/')} 内)`);
      return;
    }
    S.userRate = rate;
    S.targetRate = rate;
    try {
      if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
        chrome.storage.local.set({ [STORAGE_KEY_RATE]: rate });
      }
    } catch { /* 忽略 */ }

    const applied = applyRate('用户选择');
    if (applied === rate) {
      log(`倍速已切换为 ${rate}x`);
    } else if (applied !== null) {
      log(`倍速 ${rate}x 未生效,实际为 ${applied}x(播放器可能拒绝该档位)`);
    } else {
      log(`倍速 ${rate}x 设置失败(无可用档位)`);
    }
    renderPanel();
  }

  /**
   * 切换启用状态 —— 全程序唯一的控制入口。
   *
   * 行为约定(按用户明确要求定稿):
   *   - 开启:程序开始并**持续运行**;状态写入存储,切集/刷新/翻页都保持开启;
   *   - 关闭:程序**彻底停手**并保持关闭,直到用户再次手动开启;
   *   - 不存在"记住上次选择"之类第二选项 —— 持久化是这个开关自身的语义。
   *
   * 关闭必须"彻底":只改标志位而不清定时器,会出现
   * "界面显示已停用、倍速仍被改写"的假关闭。
   */
  function setEnabled(on) {
    if (S.enabled === on) { renderToggle(); return; }
    S.enabled = on;

    try {
      if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
        // 开关状态**无条件持久化**:这就是"翻到下一个视频不改变开关状态"的实现方式
        chrome.storage.local.set({ [STORAGE_KEY_ENABLED]: on });
      }
    } catch { /* 忽略 */ }

    if (on) {
      log('开关已开启:开始自动播放与跳过,并将持续运行(切集/刷新都保持)');
      S.explainedNoSkip = false;
      start();
    } else {
      log('开关已关闭:停止所有自动化,并保持关闭直到再次手动开启');
      log('  (不会暂停你正在看的视频)');
      stop();
      S.state = 'DISABLED';
    }

    renderToggle();
    renderPanel();
  }

  /* ==================== 开关必须"一处关闭,处处关闭" ====================
   * 真实故障(2026-09 用户日志):
   *   ```
   *   16:42:58 [video]      开关已关闭:停止所有自动化,并保持关闭直到再次手动开启
   *   16:42:59 [index.html] 当前节点不是视频 → 跳过(…)      ← 其它 frame 还在动手
   *   16:42:59 [blank]      跳过非视频节点(累计 1 次…)      ← 真的把页面点走了
   *   ```
   *
   * 根因:`S.enabled` 只是**本 frame 内存里的一个布尔值**。点开关的那个 frame
   * 把新状态写进了 `chrome.storage.local`,但**没有任何 frame 监听存储变化** ——
   * 其它 frame 内存里仍然是 true,于是继续工作。
   *
   * 为什么"恰好 1 秒后才开始动":被关闭的那个 frame 同时停掉了看门狗,
   * "本标签页有视频"心跳 2.5 秒后过期,别的 frame 的三道闸门随即放行 ——
   * 时间点严丝合缝,这也是这条因果链的直接证据。
   *
   * 修法:监听 `chrome.storage.local`,开关一变就在每个 frame 本地跟随启停。
   * 不会形成回环:`setEnabled` 开头就有 `if (S.enabled === on) return` 的幂等闸门。
   */
  function readEnabledFromChange(changes) {
    if (!changes || typeof changes !== 'object') return undefined;
    const c = changes[STORAGE_KEY_ENABLED];
    if (!c || !('newValue' in c)) return undefined;    // 不是开关的变化 → 不关心
    return c.newValue === true;    // 只认布尔 true,其余一律按"关闭"(失败即安全)
  }

  /** 把外部(别的 frame / popup)对开关的改动应用到本 frame。
   *  返回"是否真的发生了变化" —— 便于日志与测试。 */
  function applyExternalEnabled(on, from) {
    const want = on === true;
    if (S.enabled === want) return false;              // 幂等:值没变就什么都不做
    log(`开关被其它页面改动:${want ? '开启' : '关闭'}(${from || '存储变化'}) —— 本 frame 同步跟随`);
    setEnabled(want);
    return true;
  }

  try {
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local') return;
        const on = readEnabledFromChange(changes);
        if (on === undefined) return;
        applyExternalEnabled(on, 'chrome.storage.onChanged');
      });
    }
  } catch { /* 存储 API 不可用时忽略:此时退化为"只有点开关的 frame 会停" */ }

  /* ==================== 与 popup / background 的通信 ====================
   * 扩展面板(popup)上的"开始/停止"按钮通过 background 转发到这里。
   * 必须与面板上的开关共用 setEnabled(),否则两处状态会不一致
   * —— 曾出现过"popup 显示已开启、实际引擎没跑"的隐患。
   */
  try {
    if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
      chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
        if (!msg || typeof msg.type !== 'string') return false;
        if (msg.type === 'START') {
          setEnabled(true);
          sendResponse && sendResponse({ ok: true, enabled: S.enabled });
          return false;
        }
        if (msg.type === 'STOP') {
          setEnabled(false);
          sendResponse && sendResponse({ ok: true, enabled: S.enabled });
          return false;
        }
        if (msg.type === 'GET_STATE') {
          sendResponse && sendResponse({
            ok: true,
            enabled: S.enabled,
            state: S.state,
            rate: S.appliedRate,
            skips: S.skips,
            advances: S.advances,
            bound: S.boundCount,
            completion: S.lastCompletionCheck,
          });
          return false;
        }
        return false;
      });
    }
  } catch { /* 非扩展环境下忽略 */ }

  /** 发起系统通知。
   *  内容脚本没有 chrome.notifications 权限,必须转交 background 执行。
   *  之所以需要它:被"未完成任务"拦住时,用户很可能已经切到别的窗口,
   *  只靠页面上的面板提示是看不到的。 */
  function notify(title, body) {
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
        chrome.runtime.sendMessage({ type: 'NOTIFY', title, body }).catch(() => {});
      }
    } catch { /* 忽略 */ }
  }

  /** 把状态实时上报给 background,便于 popup 显示。
   *  用节流避免每秒都发消息(看门狗是 1Hz 的)。 */
  let lastReportAt = 0;
  function reportStatus() {
    const now = Date.now();
    if (now - lastReportAt < 1500) return;
    lastReportAt = now;
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
        chrome.runtime.sendMessage({
          type: 'ENGINE_STATUS',
          payload: {
            enabled: S.enabled,
            state: S.state,
            rate: S.appliedRate,
            skips: S.skips,
            advances: S.advances,
            bound: S.boundCount,
            at: now,
          },
        }).catch(() => { /* background 未就绪时忽略 */ });
      }
    } catch { /* 忽略 */ }
  }

  /* 面板创建的时机兜底。
   * 两类问题都要覆盖:
   *   1. body 未就绪时 ensurePanel 会直接返回;
   *   2. 判定"有视频"需要等 <video> 出现,而 video.js 常常晚于 content script 注入。
   * 因此起一个有限次数的重试,直到面板建出来为止(建出来后立即停止)。 */
  (function ensurePanelEventually() {
    if (panelEl) return;
    let tries = 0;
    const iv = setInterval(() => {
      tries++;
      if (panelEl) { clearInterval(iv); return; }
      try {
        if (document.body && mayShowPanel()) { renderPanel(); }
      } catch { /* 忽略 */ }
      if (tries > 60) clearInterval(iv);      // 最多约 30 秒
    }, 500);
  })();

  /* ==================== 启动 ==================== */
  S.frameTag = makeFrameTag();
  log(`===== content script 启动 ${EXT_VERSION} =====`);
  {
    // 诊断:把"为什么显示/不显示面板"的依据全部打出来,便于排障
    const scan = scanFramesForVideo();
    const owner = readOwner();
    log(`frame 判定: isPlayerFrame=${isPlayerFrame} ignored=${ignoredHere} ` +
        `hasVideo=${hasPlayableVideoNow()} mayShowPanel=${mayShowPanel()}`);
    log(`  子树扫描: 访问 ${scan.visited} 个 frame,` +
        /* 用 shortUrl 而不是 href.slice(-40):后者取的是**末尾** 40 字符,
         * 开头被削掉后成了 `odules/video/...` 这种看着像乱码的东西(真机日志里出现过)。 */
        `有视频的=${scan.best ? shortUrl(scan.best.href) + '(video=' + scan.best.hasVid + ')' : '无'},` +
        `URL 命中播放器的 frame 数=${scan.playerUrlFrameCount}`);
    log(`  面板所有权: ${owner ? owner.id + '(心跳 ' + (Date.now() - owner.at) + 'ms 前)' : '当前无拥有者'}`);
  }

  // 先读设置,再决定要不要动播放器 —— 避免"先自动播了再被关掉"这种闪一下的行为
  loadSettings().then((v) => {
    S.enabledLoaded = true;
    S.panelPos = v[STORAGE_KEY_PANEL_POS] || null;

    /* 界面外观偏好。默认值刻意选"最不碍事"的组合:
     *   收起为矩形横条 + 日志收起 + 详情收起 —— 用户场景是"挂着不管,偶尔看一眼"。
     * 用户改过之后会被记住(存在 storage 里,跨页面生效)。 */
    S.panelView = (v.panelView === 'expanded') ? 'expanded' : 'collapsed';
    S.panelSize = ['s', 'm', 'l'].includes(v.panelSize) ? v.panelSize : 'm';
    const al = Number(v.panelAlpha);
    S.panelAlpha = Number.isFinite(al) && al >= 0.3 && al <= 1 ? al : 0.94;
    S.logOpen = v.logOpen === true;
    S.detailOpen = v.detailOpen === true;

    /* 用户选的倍速(若有)。非法值一律忽略并回落到默认上限 ——
     * 既要记住偏好,也不能因为存储里的脏值把播放器设到不支持的档位。 */
    const savedRate = Number(v[STORAGE_KEY_RATE]);
    S.userRate = Number.isFinite(savedRate) && savedRate > 0 && savedRate <= CONFIG.rateCeiling
      ? savedRate
      : null;
    S.userRateLoaded = true;
    S.rateSelectSig = '';            // 强制下拉框按读回的档位重建
    if (S.userRate !== null) {
      S.targetRate = S.userRate;
      // 若视频已绑定,立刻把用户偏好应用上去
      if (S.video) applyRate('载入用户偏好');
    }

    /* 静音选择同样来自存储 —— 三态:
     *   null(键不存在) → 从未选择,程序不碰静音状态;
     *   true / false    → 用户明确选过,按选择设置(切集/刷新后继续生效)。 */
    S.muteChoice = parseMuteChoice(v[STORAGE_KEY_MUTE]);
    if (S.muteChoice !== null) {
      if (S.video) applyMute('载入用户偏好');
      log(`静音偏好已载入:${S.muteChoice ? '静音' : '不静音'}`);
    }

    /* 开关状态直接来自存储,不做任何二次判断。
     *
     * 这是本轮定稿的核心:开关是唯一的真值来源。
     *   - 存 true  → 本页(以及后续所有页面)继续运行
     *   - 存 false / 从未设置 → 保持关闭
     * 于是"翻到下一个视频不改变开关状态"是自动成立的 —— 每个新页面在启动时
     * 读到的都是同一个持久值,不需要任何跨页面同步机制。
     *
     * 首次安装时存储为空 → 默认关闭,避免"一装上就自动接管"。 */
    S.enabled = v[STORAGE_KEY_ENABLED] === true;

    /* 面板心跳与开关状态无关 —— **无论启用与否都要跑**。
     * 原因:用户需要面板才能找到开关。若面板只在启用时存在,
     * 那"首次打开不自动运行"就会变成"首次打开什么都没有",用户以为功能坏了
     * (实测反馈过这个误解)。心跳会持续确认自己是否该拥有面板,
     * 因此即使上一个 frame 被销毁,面板也会在两秒内自动回来。 */
    startPanelHeartbeat();

    /* 读设置是异步的,而面板可能在读回之前就已经渲染过一次,
     * 那时按钮还停在初始文案 —— 结果出现"按钮显示已停用、程序却在运行"的脱节。
     * 这里读回后强制刷新一次按钮与面板,保证显示与实际一致。 */
    renderToggle();
    renderPanel();

    if (!S.enabled) {
      S.state = 'DISABLED';
      log('开关处于关闭状态 —— 程序不会自动播放或跳过');
      log('  点面板右上角的按钮(或扩展图标里的"开启自动播放")即可启用');
      log('  开启后会持续运行:切集、刷新、翻页都保持开启,直到你手动关闭');
      return;
    }

    log('开关为开启状态(来自上次的选择) —— 继续自动播放与跳过');
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => waitForVideo(), { once: true });
    } else {
      waitForVideo();
    }
  });

  /** 显式启动 —— 首次启动与"重新启用"是两条不同的路径,必须分开处理。
   *
   *  真实事故:用户暂停→停用程序→再开启,视频不再自动播放。
   *  根因是早期版本只有一条路径 `waitForVideo()`,而它开头就 `findVideo()`,
   *  找到后调 bind(),而 bind() 发现"是同一个元素"便直接 return ——
   *  于是**看门狗没有重启**,视频就一直停在那里。
   *
   *  两条路径的差别:
   *    - 首次启动:需要找视频(找不到就观察等待);
   *    - 重新启用:视频和监听都还在,需要的是**唤醒**(重启看门狗 + 立即起播)。
   */
  function start() {
    /* 清掉可能残留的"用户暂停"状态 —— 用户重新开启程序,就是要它开始工作,
     * 其中也包括解除"按你的暂停停住"(否则开了一次却永远不动)。
     *
     * 顺序很关键:先清,再唤醒。若反过来,唤醒时因用户暂停标记仍为 true 而
     * 拒绝恢复,就会表现为"开启后不自动播放"(实测反馈过这个 bug)。
     * 另外"点开关按钮"本身也是一次 pointerdown,可能刚刚又把归因时刻标上,
     * 因此这里无条件清除,不依赖过滤器的正确性。 */
    clearUserPaused();

    /* 开启时申请 Web Lock:降低后台标签页的定时器节流,让后台恢复更及时(v2.8)。
     * 这里申请而不是在 bind 里申请 —— 开关是"程序在工作"的唯一真值来源。 */
    holdBackgroundWebLock();

    if (S.video && S.video.isConnected) {
      /* 路径 B:视频元素仍在文档里 → 唤醒。
       * 必须同时做三件事:
       *   1. 清除暂停状态(否则 ensureStarted 会被它挡住);
       *   2. 重新挂监听(stop() 时解绑过,否则收不到 ended/pause 事件);
       *   3. 重启看门狗并立即尝试起播 —— 只挂监听不重启看门狗的话,
       *      视频会一直停在暂停位置(实测反馈过这个 bug)。 */
      const v = S.video;
      log(`开关已开启:唤醒已绑定的视频(paused=${v.paused} currentTime=${fmt(v.currentTime)} 暂停状态已清=${!S.userPausedHold})`);
      if (S.boundToVideo !== S.video) {
        bind(S.video);               // 重新挂监听(S.video 不变,走 rebind 分支)
      }
      startWatchdog();
      ensureStarted();
      // 起播后的即时复核:若此刻仍在暂停,说明有东西挡住了,直接报出来
      if (S.video && S.video.paused && !S.video.ended) {
        log(`唤醒后仍处于暂停状态(paused=${S.video.paused}) —— 看门狗将继续每秒重试`);
      }
      renderPanel();
      return;
    }

    // 路径 A:首次启动,或原视频元素已从页面移除
    if (S.video && !S.video.isConnected) {
      log('原有视频元素已从页面移除,重新定位');
      S.video = null;
      S.boundToVideo = null;
      S.appliedRate = null;
    }
    waitForVideo();
  }

  /** 清除"用户暂停"意图:归因时刻与持久标记一起清。
   *  调用场景都是"上下文变了,旧意图不再适用":停用程序、重新开启、绑定新视频。 */
  function clearUserPaused() {
    S.userPausedAt = 0;
    S.userPausedHold = false;
    S.pausedHoldLogged = false;
  }

  /** 彻底停手:清掉所有定时器与观察者,并**解绑视频事件**。
   *
   *  必须解绑的原因(真实事故):程序停用后视频仍被自动恢复播放。
   *  根因是只清了定时器,却留着 pause/ended 监听器 —— 一旦触发,
   *  监听器里的恢复逻辑照样会调 play()。只清定时器不算停用。
   *
   *  注意两点:
   *    1. **不暂停视频** —— 用户关掉自动化,不代表要把正在看的视频也关掉;
   *    2. **保留 S.video 引用** —— 重新开启时要靠它"唤醒"而不是重新查找,
   *       否则会退化成"重新打开页面"的行为(实测反馈过:开启后不自动播放)。
   */
  function stop() {
    try { clearInterval(S.watchdog); } catch { /* 忽略 */ }
    try { clearTimeout(S.guardTimer); } catch { /* 忽略 */ }
    clearPlaylistWatch();
    /* 已排定但还没执行的"跳过非视频节点"也必须撤销 ——
     * 否则关闭开关后 800ms 它照样会把页面点走(与"停用后仍自动播放"同类的事故)。 */
    try { clearTimeout(S.skipTimer); } catch { /* 忽略 */ }
    S.skipTimer = null;
    /* 同理:已排定的"重试点下一节"也要撤销,否则关掉开关后它还会去点。 */
    try { clearTimeout(S.advanceTimer); } catch { /* 忽略 */ }
    S.advanceTimer = null;
    S.advanceRetries = 0;
    releaseSkipLock();
    S.watchdog = null;
    S.guardTimer = null;
    S.watchdogVideo = null;          // 记录看门狗当前看守的元素,便于判断是否需重启
    clearInterval(S.panelBeat);      // 面板心跳也要停
    clearInterval(S.continueBeat);   // 推进检查也要停
    S.panelBeat = null;
    S.continueBeat = null;
    releasePanel();                  // 交出面板所有权,让别的 frame 可以接管

    // 解绑视频监听:这是"停用后不再干预播放"的关键一步
    if (S.video) unbind(S.video);
    S.boundToVideo = null;           // 已解绑,重新启用时需要重新挂监听

    /* 注意:用户意图监听器**故意不重置**。
     * 它是匿名监听、无法移除,若把标志复位,重新启用时会再追加一层,
     * 导致一次点击被记录多次(实测:绑定 3 次 → 记 3 次)。
     * 它自身带 enabled 与面板点击过滤,停用期间不会误记。 */
    clearUserPaused();               // 但意图状态要清,避免"停用前的暂停意图"残留

    if (S.waiter) {
      try { S.waiter.iv && clearInterval(S.waiter.iv); } catch { /* 忽略 */ }
      try { S.waiter.mo && S.waiter.mo.disconnect(); } catch { /* 忽略 */ }
      S.waiter = null;
    }

    // 清空延迟动作的中间状态,防止残留的 setTimeout 回调继续动作
    S.advanceScheduled = false;
    S.resumeAttempts = 0;
    S.startAttempts = 0;
    /* 后台自动恢复的中间状态也要清:停用后不该再有任何重试,也不该占着 Web Lock */
    S.hiddenPaused = false;
    S.hiddenFirstAt = 0;
    S.hiddenTries = 0;
    S.hiddenDelay = 0;
    S.hiddenLastTryAt = 0;
    S.hiddenNotifyCount = 0;
    releaseBackgroundWebLock();
  }

  function waitForVideo() {
    if (!S.enabled) return;          // 已停用则不再观察,避免"关了还在后台绑定"
    if (!isPlayerFrame) {
      // 非播放器 frame:仍然观察,因为超星可能把播放器内联到其它 frame
      log('当前 frame 不是播放器模块,继续观察是否出现 <video>');
    }
    const v = findVideo();
    if (v) { bind(v); return; }

    S.state = 'WAITING_VIDEO';
    renderPanel();
    log('等待视频元素出现…');

    let iv = null;                        // 兜底轮询句柄(两条捕获路径共用,见下)
    const mo = new MutationObserver(() => {
      if (!S.enabled) { mo.disconnect(); return; }
      const found = findVideo();
      if (found) {
        mo.disconnect();
        /* v2.6:这里必须**连兜底轮询一起停掉**。
         * 真实日志:同一个视频先被 MutationObserver 捕获,0.5 秒后又被轮询"捕获"一次,
         * 于是每个节点都打两行"捕获到视频"、白跑一遍 findVideo + bind。
         * 原因是这条路径只 disconnect 了自己,没管轮询和 S.waiter。 */
        if (iv) clearInterval(iv);
        S.waiter = null;
        log('MutationObserver 捕获到视频');
        bind(found);
      }
    });
    mo.observe(document.documentElement, { childList: true, subtree: true });

    /* 兜底轮询:某些播放器不产生 DOM 变更(例如早已存在但被隐藏)
     *
     * 句柄用上面那个 `let iv`,因为 MutationObserver 那条路径也要能把它停掉
     * (两条路径捕获的是同一个视频,谁先命中都该把另一条收掉)。
     *
     * 两处 v2.5 的收敛(都是被真机日志逼出来的):
     *   ① 空壳 frame 降频:实测同一页面有 **6 个 about:blank 子 frame**,
     *      每个都 500ms 轮询一次、一跑就是几小时 —— 白白烧 CPU。
     *      它们只可能在站点注入模块之后才有视频,因此隔一个 tick 才真正检查一次
     *      (实际 1 秒),行为不变、开销减半。
     *   ② 判定时间改为**按真实毫秒**:原来写的是 `tries === 12`(500ms × 12),
     *      把语义和轮询频率绑死了 —— 上面一降频,6 秒就会悄悄变成 12 秒。
     *      这类"魔法数字绑死频率"的写法,改了频率就会静默变语义,值得单独记一笔。 */
    let tries = 0;
    const waitStartedAt = Date.now();
    let nonVideoChecked = false;
    let longWaitLogged = false;
    const halfRate = (() => {
      try { return !isPlayerFrame && /^about:blank/.test(location.href); } catch { return false; }
    })();

    iv = setInterval(() => {
      if (!S.enabled) { clearInterval(iv); mo.disconnect(); S.waiter = null; return; }
      tries++;
      if (halfRate && tries % 2 === 0) return;   // 空壳 frame:隔一次才检查

      const found = findVideo();
      if (found) {
        clearInterval(iv); mo.disconnect();
        S.waiter = null;
        log('轮询捕获到视频');
        clearAdvance();          // 有新视频了,交接标记作废
        bind(found);
        return;
      }
      const waitedMs = Date.now() - waitStartedAt;

      /* ===== 非视频节点的接管处理 =====
       * 场景:本 frame 是接管后的顶层 frame,当前节点没有视频。
       * 若"刚刚发生过推进"(readAdvance 有标记),说明站点切换到了一个
       * 非视频节点(测验 / 文档),此时不该干等 —— 应当继续往下跳。
       *
       * 等 6 秒(非视频等待下限)再跳,是给站点留出"其实有视频但还在加载"的余地。
       * v2.3 起这里也必须过三道闸门(canConcludeNonVideo):6 秒只是**下限**,
       * 只要子树里、或本标签页的心跳里还有视频,就继续等 ——
       * 否则"视频加载慢"会被当成"非视频节点"(事故根因之一)。 */
      if (!nonVideoChecked && waitedMs >= CONFIG.nonVideoWaitMs) {
        nonVideoChecked = true;
        const adv = readAdvance();
        if (adv && canConcludeNonVideo()) {
          log(`切到新节点后 ${Math.round(waitedMs / 1000)} 秒内未出现视频 —— 判定为非视频节点(测验/文档)`);
          log('  上一个动作是"推进",因此继续跳过该节点');
          log(`  依据:${videoDiagText()}`);
          clearInterval(iv); mo.disconnect();
          S.waiter = null;
          S.state = 'SKIPPING';
          renderPanel();
          skipNonVideoNode();
          return;
        }
        if (adv) logGraceWaitOnce();
      }

      /* 长轮询提示:整场只提示一次(v2.5)。
       * 原来每 2 分钟一条,在空壳 frame 上会持续刷屏(一夜几小时 = 上百条),
       * 而它要传达的信息看一次就够了 —— 多出来的只会把真正有用的日志挤掉。 */
      if (!longWaitLogged && waitedMs >= CONFIG.longWaitNoticeMs) {
        longWaitLogged = true;
        log('已等待视频超过 20 分钟 —— 若长时间无反应,请查看当前节点是否为测验/文档');
      }
    }, 500);

    // 记录等待器,便于 stop() 彻底清理
    S.waiter = { mo, iv };

    // 把面板也显示在等视频阶段,方便第一次联调
    ensurePanel();
  }
})();

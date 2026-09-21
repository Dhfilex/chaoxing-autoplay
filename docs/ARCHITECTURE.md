# 网课自动播放扩展 · 架构与决策记录

> 目标站点:超星学习通 / 泛雅(`*.chaoxing.com`)
> 交付形态:Chrome/Edge MV3 扩展
> 红线:**只做真实播放的自动化,不触碰任何上报接口、不伪造进度数据**

---

## 一、真机探测事实(一切设计的地基)

以下数据全部来自在真实课程视频页上运行的探测脚本(`tools/chaoxing-probe.js`、
`tools/rate-probe.js`),**不是推测**。凡是写成"实测"的数字,都可以拿这两个脚本复核。

### 1.1 页面结构:4 层 iframe 嵌套

```
TOP  https://mooc1.chaoxing.com/mycourse/studentstudy?chapterId=...   video=0  ← 主页面
 └─ #iframe   /mooc-ans/knowledge/cards?...                            video=0  ← 章节卡片页
    └─ (无名)  /ananas/modules/video/index.html?v=...                  video=1  ← 播放器在这
       └─ #mindmap                                                     video=0  ← 思维导图,忽略
```

**直接后果**:`content_scripts` 必须 `all_frames: true`,否则永远碰不到 `<video>`。
适配器必须能穿透 frame 树,而不是在主页面 `document` 上找视频。

### 1.2 播放器

| 项目 | 实测值 |
|---|---|
| 内核 | **video.js** 标准播放器 |
| 视频元素 | `<video id="video_html5_api" class="vjs-tech">` |
| 祖先链 | `video < div#video.video-js < div#reader < div.fullScreenContainer < div.prev_video_left < div.main.clearfix` |
| `preservesPitch` | `true`(真机已为 true) |
| `playbackRate` 属性 | **未被任何脚本重写**(走原型) |

### 1.3 倍速能力(最关键的一组数据)

```
档位集合        : [0.5, 1, 1.25, 1.5, 2]
倍速上限        : 2.0
UI 菜单文本     : "2x" / "1.5x" / "1.25x" / "1x, 选择" / "0.75x"
写入语义        : want=2 → got=2       ✅ 生效
                  want=2.5 → got=1     ❌ 超范围
                  want=16 → got=1      ❌ 超范围
restoredToOrig  : true(原值可精确还原)
```

**这条 `got=1` 是整个项目最重要的发现**:

- video.js 对**超出档位的值**不是"夹取到最近档位",而是**回落到 1x**;
- 因此绝不能写"先随便设一个值,再读回来用"的通用写法 ——
  某个边界情况下课程会被**静默降到 1x**,而调用方以为设置成功了;
- 正确做法:**只从档位集合里取值,写后校验,失败按档位降级**。

### 1.4 节点推进

| 用途 | 选择器 | 实测状态 |
|---|---|---|
| **下一节(可用)** | `#prevNextFocusNext` | `visible=true` ✅ |
| 上一节 | `#prevNextFocusPrev` | `visible=true` |
| 继续学习 | `.keepLearning` | — |
| 章节树 | `#coursetree.onetoone.posCatalog`,节点 `.posCatalog_select` × 73 | — |

**实测陷阱**:页面里存在**两组**"下一节"元素:

```
① div#prevNextFocusNext.jb_btn.jb_btn_92.fs14.prev_next   visible=TRUE   ✅ 点这个
② a.jb_btn.jb_btn_92.fr.fs14 / a.bluebtn02.prebutton.nextChapter   visible=FALSE
```

②是旧版模板的隐藏残留。**必须先校验可见性再点击** —— 点错会静默失败
("脚本跑过了但没换集"),是这类工具最难排查的故障之一。此规则已固化为
`dom.ts` 的 `findNextLessonButton()`,并有专门测试覆盖。

### 1.5 任务点确认弹窗(推进链路的最后一环)

**这是整个项目最容易写错、也最容易越界的地方。**

站点在"点击下一节"之后会检查任务点是否完成(源码实测):

```javascript
// PCount.next(count, chapterId, courseId, clazzid, knowledgestr, checkType)
if (typeof checkType != "undefined" && checkType && !courseEnded && checkJob()) {
    showCheckDiv(true);   // 弹出确认框
    return;               // ★ 跳转被中断,等用户选择
}
```

- `checkJob()`:在 `#iframe` 里找 `.ans-job-icon`,只要有一个父级没有
  `.ans-job-finished` 就算"有未完成任务"。
- `showCheckDiv(true)`:显示 `.jobFinishTip`,并
  `.nextChapter.show()` / `.preChapter.hide()`。

弹窗真实结构(实测 HTML):

```html
<div class="maskDiv jobFinishTip">
  <div class="popDiv wid440 popMove">
    <p class="popWord2 jobLimitTip">当前章节还有任务点未完成,是否去完成?</p>
    <div class="popBottom">
      <a class="... preChapter"  onclick="closeDeleteWindow();PCount.previous(...)">上一节</a>
      <a class="... nextChapter" onclick="closeDeleteWindow();PCount.next(...)">下一节</a>
      <a class="btnBlue popMoveDele" onclick="scroll2Job()">去学习</a>
    </div>
  </div>
</div>
```

**关键点:`.nextChapter` 的 `PCount.next(...)` 参数里没有 `checkType`** ——
所以点它会**直接跳转,不再检查任务点**。

⚠️ 弹窗位于**祖先 frame 的文档**(按钮与 `PCount` 都在学生页),
而内容脚本运行在播放器 frame,因此查找必须**跨 frame**。

### 1.6 合规边界:一条必须区分的界线

弹窗里三个选项**性质完全不同**:

| 选项 | 性质 | 是否自动化 |
|---|---|---|
| **下一节**(`.nextChapter`) | 用户**自己的选择权** —— 站点主动提供了"不完成任务也继续看"的入口 | ✅ 自动化(等价于用户手动点它) |
| **去学习**(`.popMoveDele`) | 指引用户去完成练习题 | ❌ **绝不点击** |
| 上一节(`.preChapter`) | 反方向,与本工具意图相反 | ❌ 不点击(显式拒绝并报告) |

**开发纪律**:

- 兜底选择器里**绝不能包含 `.popMoveDele`**。曾经写进去过,后果是
  一旦"下一节"不可见就会点"去学习",把用户送进任务页 —— 与需求正好相反。
- 代码中**不得出现** `scroll2Job` 或对任务相关元素的 `.click()`。
- 两条均已固化为结构测试断言(见 `tools/test-content-structure.mjs` 第 13 节)。

**区分标准**:

> 帮用户**选择**他要走的路 → 可以自动化;
> 替用户**完成**他该做的事 → 绝不参与。

### 1.7 明确忽略的 frame

`#reportFrame`(埋点上报)、`#popFrameId`、`#hidePopFrameId`、`#voteIframe`、
`#mindmap`、`ueditor_0`。其中 **`#reportFrame` 属于合规红线,绝不触碰**。

---

## 二、设计决策表(含被否决的方案)

| 决策 | 选择 | 被否决的方案 | 理由 |
|---|---|---|---|
| 倍速实现 | **直设 `video.playbackRate`** | 点击 UI 档位菜单 | 实测直设即可生效且属性未被重写。少一条脆弱的交互路径,且菜单需要展开、有懒渲染风险 |
| 倍速上限 | 从档位集取 `min(max(档位), ceiling)`,默认 2.0 | 硬编码 2 / 允许任意值 | 档位是**离散集合**;写超范围值会被回落到 1x |
| 自愈回路 | **不实现** | 监听 `ratechange` 并在 300ms 内重设 | 实测 `restoredToOrig=true`,没有脚本抢控制权。过度自愈会引入无谓写入抖动,反而可能被站点判定为异常 |
| 漂移处理 | 廉价的 `reassert()` 复核 | 常驻高频监听 | 切清晰度/切集会让播放器重建实例并重置倍速,只需在 `playing`/`loadedmetadata` 时复核 |
| 架构形态 | 内核 + 站点适配器分离 | 选择器散落在业务逻辑里 | 超星改版频繁。选择器集中在 `selectors.ts`,改版时只改这一处 + 更新固件 |
| 引擎实现 | 手写状态机(12 状态) | XState 等状态机库 | 零依赖、可读性优先;迁移表用显式 `switch` 写,任何人 5 分钟能读懂 |
| 测试框架 | 手写断言 + `node 文件.ts` | vitest / jest | Node 24 **原生剥离 TS 类型**,零依赖直接跑通;省掉整个工具链的安装与网络风险 |
| 静音偏好(v2.4) | **三态:`null`(跟随) / `true`(静音) / `false`(不静音)** | 布尔,默认"不静音" | 布尔默认值会让程序**主动去改页面**:既改变老用户行为,又可能因浏览器"只允许静音视频自动播放"而让 `play()` 被拒 → 新功能弄坏老功能。`null` = 用户没选过,一行都不碰 |
| 静音与手动操作 | 面板选择是唯一真值来源,漂移即改回 | 检测到用户点了播放器音量按钮就放弃干预 | 暂停是**动作**(必须让路),静音是**已表达过的偏好**(必须守约)。判错方向也安全:静音播放的课没人会去听 |
| 静音与总开关 | 关掉开关后**不再干预**静音状态,也不把已静音的视频改回有声 | 关闭时"恢复原状" | 与"停用不暂停你正在看的视频"同一条约定:停用 = 交还控制权,不是替用户做决定 |
| 开关状态传播(v2.5) | **每个 frame 监听 `chrome.storage.local`,在本地跟随启停** | 用 `chrome.runtime.sendMessage` 广播 / 只让顶层 frame 存状态 | 存储**本来就是**跨 frame 的真值来源(面板与 popup 都写它),再引入一条广播通道等于多一份要同步的状态。监听里带幂等闸门,不会回环(见 4.9 问题 1) |

---

## 三、架构分层

```
┌─────────────────────────────────────────────────────────┐
│ apps/extension/            (浏览器层,薄)                │
│   manifest.json   MV3 清单,all_frames=true              │
│   content.js      frame 角色判定 + 事件桥接              │
│   background.js   状态中转 + alarms 兜底调度             │
│   popup.html      状态面板 / 开始停止 / 倍速上限配置     │
├─────────────────────────────────────────────────────────┤
│ packages/adapters/chaoxing/   (站点适配层)              │
│   selectors.ts    所有选择器,每项标注实测来源            │
│   dom.ts          穿透 frame / 读档位 / 可见性校验       │
├─────────────────────────────────────────────────────────┤
│ packages/core/             (引擎层,零平台依赖)          │
│   types/video.ts          档位契约                       │
│   engine/speed-controller.ts  倍速控制                   │
│   engine/playback-engine.ts   播放状态机                 │
│   engine/types.ts         State / Command / Event 契约   │
└─────────────────────────────────────────────────────────┘
```

**关键约束**:`packages/core` **不引用任何浏览器 API、DOM、计时器**。
它只输出"事件 + 应执行的命令",副作用由外壳执行。这让"2 小时视频播完 → 切下一节
→ 课程结束"的完整路径能在纯 Node 里**毫秒级**跑完并断言。

### 状态机

```
IDLE → RESOLVING → PROBING/PREPARING → PLAYING
                                          │
              ┌─── stalled ────→ RECOVERING ──┘
              │
              └─── ended ───→ VERIFYING_END ──confirmed──→ GUARD_WAIT
                                   │                          │
                              rejected                        │
                                   ↓                          ↓
                                PLAYING                   ADVANCING
                                                              │
                            ┌── advanced ──→ RESOLVING        │
                            ├── course-end ─→ COMPLETED       │
                            └── blocked ────→ BLOCKED         │
非视频节点: PROBING ──no video──→ SKIPPING ──→ ADVANCING      │
```

三个**必要**状态,不是可选装饰:

- **`GUARD_WAIT`**:视频结束后等 3 秒再切下一节。站点自己的学习计时/上报逻辑
  在 `ended` 之后还要跑一会儿 —— 这是合规边界的一部分(不抢跑)。
- **`SKIPPING`**:队列里混有文档/测验/直播节点,"探不到视频"是**正常事件**
  而非错误。跳过并继续,但有熔断上限(`maxSkips`)。
- **`BLOCKED`**:遇到"必须先做测验"这类节点时**停下并通知人类**,
  而不是硬闯。这是"辅助工具"与"作弊工具"的分界线。

---

## 四、踩过的坑(必读)

这一节是本项目最值钱的部分。每条都是真实发生过的故障。

### 4.1 测试环境与交付环境不一致 → 检查形同虚设

探针曾被写成 `return (async function(){...})()`,用于让测试台能 `await` 它。
**测试台是把代码包进函数体执行的,那里 `return` 合法;但控制台的求值语义是
`eval(代码)`,顶层 `return` 直接报 `Illegal return statement`。**

→ 修正:整段改为括号包住的 IIFE(表达式),
并在测试中加入**"交付形态检查"**:用精确词法扫描确认没有顶层 `return`。

### 4.2 静默失败:代码从未执行,却"全部测试通过"

修 4.1 时引入新缺陷:测试台用 `'return ' + 源码` 拼接,而源码以 `/* 注释 */` 开头。
`return` 与表达式被换行隔开 → **ASI 自动插入分号** → 变成 `return;` →
整段探针成为**不可达死代码**:不报错、不执行、零日志。

`node --check` 通过(语法合法)、`AsyncFunction` 构造成功(构造也没错)——
唯一破绽是运行时行为。是靠 `fn.toString()` 看到 `return /* ===` 才定位到。

→ 修正:拼接时用括号包成单个表达式,并加入**"执行性检查"**:
断言"确实产生了日志输出",而不只是断言"结果对不对"。

### 4.3 用自己的假设验证自己的实现

SpeedController 的单测最初用"**夹取到最近档位**"的假播放器,全绿。
但真机行为是"**回落到 1x**" —— 两者对 `blockedRates` 的期望完全不同。
**假播放器按我的假设实现,于是测试通过这件事本身没有意义。**

→ 修正:假播放器的写入语义**逐条复刻真机**(见 1.3),
并在注释里标明每段假实现模拟的是哪一种真实行为。

### 4.4 假 DOM 的两个真 bug(反噬测试)

| bug | 表现 | 根因 |
|---|---|---|
| `visibility: false` 被吞 | 所有隐藏元素被当成可见,"可见性过滤"测试静默失效 | 构造器写了 `opts.visibility \|\| null`,而 `false \|\| null === null`。**必须用 `??`** |
| `querySelectorAll` 不递归子节点 | 读倍速档位返回空数组 | 早期实现只查 selector 映射表,不遍历 `children` |

→ 教训:**测试设施本身也需要被怀疑**。当"适配器在假 DOM 里失败、在真机里明显正常"时,
先怀疑假 DOM。

### 4.5 类型签名与实现不符

`dom.ts` 的 `queryAll(win, sel)` 假设第一个参数一定是 window,
但 `readRateMenu` 传入的是**元素**(菜单根节点),导致取 `element.document` 得到
`ReferenceError`,被 `safe()` 吞掉后返回空数组。

→ 修正:引入 `QueryRoot = FrameLike | Element` 并显式分支。

### 4.6 沙箱环境限制(影响工程实现)

| 限制 | 现象 | 应对 |
|---|---|---|
| **进程不能开命名管道** | `child_process.spawn/spawnSync` 带 `stdio:'pipe'`(含 `encoding:'utf8'`)→ EPERM | 子进程输出改为"父进程 `openSync` + `stdio: fd`"直接落盘 |
| `cmd.exe` shell 重定向不可用 | `cmd /c "... > file"` 退出码 1,且输出文件从未被创建 | 同上,完全不用 shell |
| **无头 Chrome 无法启动** | `FATAL: mojo platform_channel.cc:108 Check failed` —— Chrome 的多进程 IPC 走命名管道 | 放弃浏览器内验证,改用**假 DOM 单元测试**(这也是假 DOM 存在的原因之一) |
| Chrome profile 目录 | 系统临时目录不可写,`ProcessSingleton` 锁文件创建失败 | 若将来能跑浏览器,profile 需放在工作区内 |

### 4.7 编码陷阱(反复踩)

| 场景 | 现象 | 应对 |
|---|---|---|
| 用 `Get-Content -Raw` 读 UTF-8 源码再回写 | 字节被按 GBK 解码,某些字符变 `?`,行尾被吃掉 → 复制出的文件出现语法错误 | 一律用 `[System.IO.File]::ReadAllBytes` + `UTF8.GetString`,或用文件工具 |
| Windows 记事本与工具写入的换行符混合 | `\r\n` 与 `\n` 混排 | 解析前统一 `replace(/\r\n?/g, '\n')` |

### 4.8 时序陷阱:判定早于事实(v2.3 的事故,最贵的一次)

**现象**:用户开启后反馈「**每一节都被跳过,连有视频的节也逃不掉**」。

**事故链条**(真机日志逐行可复现):

1. `content_scripts.run_at = document_idle`,脚本注入时播放器**还没创建 `<video>`**
   —— 实测要等 0.2~0.4 秒(`frame 判定: isPlayerFrame=true hasVideo=false`,
   0.2 秒后才是 `MutationObserver 捕获到视频`);
2. v2.2 在注入那一瞬间就断定「本节点没有视频」,并当场排好 800ms 后点「下一节」的定时器;
3. 视频随后出现,**但没有任何代码撤销那个定时器** → 视频刚加载出来就被点走;
4. 点击写下「刚推进过」的跨 frame 交接标记 → 新节点在注入瞬间同样满足跳过条件 → **全程连跳**。

**为什么测试没拦住**:结构测试只断言「代码里有跳过逻辑」,行为测试只喂「已经准备好」的状态;
**没有任何一个测试检查"在那个时刻它该不该跳过"**。这是一个纯粹的**时序**缺陷,
而当时的所有测试都是**无时间维度**的。

**修正(三道闸门,任何一道不通过就绝不点「下一节」)**:

| 闸门 | 实现 | 挡住的环节 |
|---|---|---|
| ① 观察期 | `nodeAgeMs() >= NONVIDEO_GRACE_MS`(3500ms) | 环节 ②:注入瞬间下结论 |
| ② 播放器 frame 永不跳过 | `canConcludeNonVideo()` 里 `if (isPlayerFrame) return false` | 环节 ①③:播放器层自己判非视频 |
| ③ 动手前复核 | 定时器回调 + `advanceToNext(..., 'nonvideo')` 再验一次 | 环节 ③:视频出现后仍点下去 |

配套修正:
- `S.skipTimer` 可撤销 —— `bind()` 绑上视频即 `cancelPendingSkip()`,连带清掉交接标记(环节 ④);
- 「本标签页此刻有视频」心跳(`sessionStorage`),让**看不到 `<video>` 的子 frame**
  (播放器里的 `about:blank` 层)也能知道不该跳 —— 它们只能看见自己的子树,扫不到父 frame;
- 节点指纹改为**沿祖先链取 `chapterId`**:v2.2 用本 frame 自己的 URL 当指纹,
  而内层 frame 的 URL 里没有 `chapterId`,于是同一节点在 5 个 frame 里算出 5 个指纹,
  去重形同虚设(真机计数 21→22→23→25→26),还会各点一次「下一节」。

**新增的行为测试** `tools/test-nonvideo-gate.mjs`:从源码**原文抽取**闸门函数,
配上可控时钟,按真机时间线逐点回放(0ms / 200ms 视频出现 / 800ms v2.2 实际点击的时刻),
断言"那一刻必须不放行"。教训:**凡是与加载时序有关的判定,测试必须带时间维度。**

代价(已向用户说明):真的没有视频的文档/测验节点,现在会先观察 3.5 秒再跳过。

### 4.9 一次真机日志复盘:五个问题(v2.5)

用户给来一份**完整的 11 分钟运行日志**。先看好消息:14:45 的视频在 2x 下 **447 秒**播完
(885 ÷ 2 ≈ 443),静音全程生效 —— **播放链路是健康的**。问题全部集中在
"视频播完之后"与"关掉开关之后"这两段。

| # | 现象(日志原文) | 根因 | 修法 |
|---|---|---|---|
| 1 | `[video] 开关已关闭` 之后 1 秒,`[index.html] [blank] [doHomeWork]` 照样"跳过非视频节点(累计 1 次…2 次)" | `S.enabled` 只是**本 frame 内存里的布尔值**;**没有任何 frame 监听 `chrome.storage.local`** | 加 `storage.onChanged` → `applyExternalEnabled()`(幂等:值没变就 return false) |
| 2 | 视频播完 → `跨 frame 均未找到可见的"下一节"按钮 … anc2[候选4/可见0]` → 只丢一句"发给开发者" | 该节**还有 1 个待完成任务点**,站点切到任务视图并隐藏了"下一节"——**站点的正常拦截**;而 `advanceToNext` 的失败分支只设了个笼统的 `BLOCKED` | 失败时先判 `isTaskBlocked()`;命中则走 `enterTaskBlocked()`(橙色提示 + 系统通知 + 打开任务页入口) |
| 3 | 十几秒内几百行重复日志,`__dshDump` 里**只剩这段刷屏** | 三行"判定为跳过"的日志写在**过闸门之后、`skipNonVideoNode()` 之前**,无条件按 tick 打;而真正决定动不动手的去重在函数内部 | 按**节点**去重(`S.skipLoggedNode`);**日志跟着动作走,不跟着 tick 走** |
| 4 | `16:43:00 / 16:43:07 / 16:43:16` 三次尝试后熔断 | 失败分支**不释放跨 frame 锁** → 别的 frame 只能等 `SKIP_LOCK_TTL=8000` 过期再试,白烧三次 | 失败即 `releaseSkipLock()`;加有界的重试梯度 `[3000, 8000, 20000]` |
| 5 | 同一页面 6 个 `about:blank` 子 frame 各跑 500ms 轮询、持续数小时 | 空壳 frame 与真正的候选 frame 用同一套轮询频率 | 空壳 frame 隔 tick 检查(实际 1 秒);"仍在等待视频"提示整场只提示一次 |

**这一节最值钱的教训(比五个修复本身更重要)**:

> **凡是"每个 frame 各存一份"的状态,都天生有"只改了一份"的风险。**
> `S.enabled` 就是活生生的例子:主 frame 的日志**如实**写着"已关闭",
> 面板也忠实地变成了"已停用",而**看不见的那几个 frame 仍在动手** ——
> 从外面看,一切正常;从结果看,关不掉。
> 凡是这种状态,都必须回答一个问题:**"它在别处被改动时,我怎么知道?"**
> 答不上来,就等着踩这条坑。

另一个次一级的教训:
**魔法数字不要绑死频率**。原实现写 `if (tries === 12)` 表示"6 秒",
一旦为了省电把轮询从 500ms 改成别的值,"6 秒"就会**静默变成别的数字**。
v2.5 全部改为按真实毫秒判断(`CONFIG.nonVideoWaitMs`)。

---

## 五、合规边界(固化为代码约束,不只是文档)

| 做 | 不做 |
|---|---|
| 模拟等价于"人手点击"的真实播放操作 | ❌ 调用任何 `/api/...` 写接口 |
| 通过公开 DOM 属性设置 `playbackRate` | ❌ 修改 `currentTime` 跳转(拖动进度条) |
| 读取公开 DOM 获取章节列表 | ❌ 伪造 `playedTime` / 完成状态 |
| 播放结束后**等待**站点自然上报 | ❌ 拦截/重放/篡改站点的计时心跳 |
| 遇到测验/直播节点停下并通知 | ❌ 绕过强制测验或人脸校验 |

**工程手段固化**:`AdapterPort` 侧不暴露任何进度写方法;
`IGNORED_FRAME_IDS` 显式排除 `#reportFrame`;
`content.js` 中不存在任何 `fetch`/`XMLHttpRequest`。

**自动化核查**(可随时复跑,按目录分层扫描):

```
apps/       干净    ← 扩展本体:零网络请求
packages/   干净    ← 内核与适配器:零网络请求
tools/      命中 2 个文件
```

`tools/` 里的 `fetch` 出现在 `cdp-run.mjs` 与 `verify-probe.mjs`,
用途是连接**本机 `127.0.0.1` 的 Chrome DevTools 协议**(离线调试工具),
不接触学习平台、不携带任何课程数据。红线只约束 `apps/` 与 `packages/`,
这两层保持零网络请求即满足要求。

---

## 六、测试策略

```
node run-all-tests.mjs          # 一条命令跑完全部 565 项(11 个套件)
node run-all-tests.mjs --verbose
```

| 套件 | 项数 | 覆盖 |
|---|---|---|
| `speed-controller.test.ts` | 49 | 档位选择、写后校验、按档位降级、漂移复核、回滚容错 |
| `playback-engine.test.ts` | 36 | 12 状态迁移、结束多信号、guard 等待、卡死恢复、跳过热熔断 |
| `adapter.test.ts` | 43 | 穿透 4 层 frame、读档位、可见性校验、跨域容错 |
| `test-rate-probe.mjs` | 32 | 探针判定逻辑、可粘贴合法性、确实被执行 |
| `test-content-regex.mjs` | 31 | 真机菜单文本解析、干扰项必须为 null、只从档位集取值 |
| `test-skip-completed.mjs` | 39 | 原文抽取判定函数,测位置判据 / 站点标记 / 边界与误判防护 |
| `test-nonvideo-gate.mjs` | 27 | **带时间维度**:回放"每节都跳过"事故时间线(见 4.8) |
| `test-mute.mjs` | 49 | 静音三态语义、**未选择时零写入**、写后校验、异常与存储故障容错 |
| `test-switch-sync.mjs` | 23 | 存储变化解析、幂等同步、只认开关键;回放"关掉开关其它 frame 还在动手"(见 4.9) |
| `test-content-structure.mjs` | 233 | 关键赋值未丢失、渲染不抛异常、开关语义、面板 UI、v2.3→v2.5 不变量 |
| `test-release.mjs` | 29 | 发布包与源版本同步、版本号一致、合规红线、校验清单相符 |
| `verify-icons.mjs` | 18 | PNG 结构 + 逐像素内容 |

**测试金字塔的取舍**:本项目的重头在**单元测试**(全部 616 项都在 Node 里跑,
总耗时约 25 秒),而不是浏览器 E2E —— 因为沙箱不允许启动 Chrome(见 4.6),
而且用假 DOM 注入"恶劣播放器行为"比真站 E2E 更可控、更快、更能覆盖边界。

**两类测试缺一不可**(4.8 的教训):
- **结构测试**(`test-content-structure.mjs`):防"语法合法但功能是死的";
- **行为测试**(`test-skip-completed.mjs` / `test-nonvideo-gate.mjs` / `test-mute.mjs`):
  防"函数存在但那个时刻判断错了"。与加载时序有关的逻辑,**必须**有行为测试。

`test-mute.mjs` 里最值钱的一条断言是"**未选择时对 muted 的写入次数为 0**" ——
它把一个"设计纪律"变成了可执行、可回归的检查项。凡是"程序不该做某事"的约定,
都应该用这种方式钉住,而不是只写在文档里。

---

## 七、里程碑与验证状态

- [x] **M0** 骨架:MV3 清单、契约、适配器、图标、测试运行器
- [x] **M1** 单视频可播:探测 + 倍速控制 + 卡死看门狗
- [x] **M2** 自动下一节:**真机验证通过** ✅
- [x] 附加能力:跳过已看完节点、单一开关、面板可拖动、倍速选择、任务点弹窗处理
- [ ] **M3** 队列与断点恢复:章节树解析、`RunState` 持久化、刷新续跑
- [ ] **M4** 鲁棒性:错误分类、熔断统计、登录失效检测
- [ ] **M5** 交付:打包脚本、日志导出

### 真机验证结论(已完成)

| 项目 | 结果 |
|---|---|
| content script 注入播放器 frame 的时机 | ✅ 正常(`MutationObserver` + 兜底轮询双通道) |
| `ended → GUARD_WAIT(3s) → 点击下一节 → 新视频加载` | ✅ **端到端跑通** |
| 倍速 2x 生效并跨切集保持 | ✅ |
| 跳过"已看完"节点(chapterId 精确匹配) | ✅ |
| 任务点确认弹窗 → 自动选择"继续下一节" | ✅ |
| 站点失焦暂停 | ⚠️ **未观察到**(实测暂停均由用户操作或站点主动行为引起) |
| 章节树 `.posCatalog_select` 懒加载 | ⏳ 未涉及(M3 才需要) |

### 尚未做的部分

1. **M3 队列与断点恢复** —— 目前只做"当前节播完 → 下一节",没有整体队列、
   没有跨会话的进度持久化;刷新后从当前节开始,不会自动续跑整个课程。
2. **打包流程** —— `content.js` 是自包含的单文件(约 2200 行),不依赖构建工具。
   引入打包器后应把已测试的 `packages/core` 逻辑替换掉内联实现。
3. **登录失效 / 风控提示** —— 目前未做专门检测。

---

## 八、面板 UI 设计

面板的设计前提来自实际使用场景:**"挂着不管,偶尔看一眼"**。
因此默认形态必须**最不挡视线**,信息必须**分层**。

### 8.1 两种形态

| 形态 | 外观 | 用途 |
|---|---|---|
| **collapsed**(默认) | 矩形横条:状态点 + 状态 + 倍速 + 静音 + 开关 + 展开按钮 | 挂着不管 —— 不挡视频 |
| **expanded** | 完整矩形面板:核心信息 + 可折叠的详细/日志 | 排障、改设置 |

切换方式:标题栏右侧按钮,或直接点标题栏。

> **曾有过"迷你胶囊"形态,已按用户反馈移除。** 胶囊虽然更小,但可点区域太小、
> 且与矩形面板风格不一致。现在的做法是"收起为矩形横条 + 收窄宽度",
> 既省地方又保持一致的矩形外观。
>
> 宽度演进:252px → **360px**(v2.4 横条里多了一个"是否静音"选择)。
> 依据是 8 个元素 + 7 个 7px 间距的估算:`252px` 时标题会被 `overflow:hidden` 裁掉,
> 连带把"版本号"一起吞了 —— 而版本号是判断"浏览器跑的是不是旧代码"的唯一凭据。
> 窄屏仍由 `min()` 兜住。
>
> 兼容处理:旧存储里的 `panelView: 'mini'` 会被归一为 `collapsed`。

**切换用 CSS class,不重建 DOM** —— 这样拖动位置、日志滚动、下拉框焦点都不会丢。

### 8.2 信息分层(默认只显示核心)

```
常用(常显)    进度 / 倍速 / 统计 / 完成判定
详细(默认折叠) 页面 URL / 视频元素 / 静音(实际状态+选择) / readyState / 档位候选 / 下一节按钮 / 判定明细
日志(默认折叠) 最近 40 条,独立开关
```

**设计理由**:早期版本把 11 行技术信息全部常显,面板一展开就是一大片,
而用户 90% 的时间只看"在不在跑、几倍速"。技术信息排障时才需要,
所以默认收起。

### 8.3 响应式与外观

- **宽度**:展开态 `min(320px, calc(100vw - 16px))`;收起态 `min(360px, ...)`
  —— 窄窗口自动收窄,不再横向溢出(早期固定 320px,窄窗口下右边缘会被裁掉)。
  (收起态更宽的理由见 8.1:横条要放下 8 个元素,否则标题与版本号会被裁。)
- **高度**:`min(46vh, calc(100vh - 16px))`,内容超出时内部滚动。
- **位置夹紧**:窗口 `resize` 时重新按**当前实际尺寸**夹紧,
  避免迷你↔展开切换后跑出屏幕。
- **尺寸**:小 / 中 / 大三档。
- **不透明度**:滑杆可调(30%~100%),背景半透明 + `backdrop-filter` 模糊。
- 以上偏好全部持久化到 `chrome.storage.local`,跨页面生效。

### 8.4 面板事件的两个纪律

1. **事件必须与渲染同步重绑**。`panelBody.innerHTML` 每次重建都会丢掉旧监听,
   因此折叠开关、任务页按钮的监听写在渲染函数内部,而不是 `ensurePanel` 里绑一次。
2. **面板自身的点击必须被排除在"用户暂停意图"之外**。
   用 `composedPath()` 而非 `contains()` 判断 —— 面板是 Shadow DOM,
   点击面板内按钮时事件会被重定向到宿主,`contains()` 可能判断不出来源。

### 8.5 一次真实事故:渲染引用未定义变量

重写面板时删掉了 `const btnInfo = findNextButton();`,
而 `detailRows` 里仍引用 `btnInfo` —— **一展开面板就抛 `ReferenceError`**。

之所以没变成"空白面板",是因为早先加过**渲染保护**(`renderPanel` 外包 try/catch,
出错时把错误画进面板)。所以用户看到的是红字错误信息,而不是一片空白。

**两层教训**:

1. 渲染保护值得保留 —— 它把"静默空白"变成了"可读的错误",省下大量猜测。
2. 但"能显示出错"不等于"没故障"。已新增结构测试第 15 节:
   静态检查渲染函数里引用的局部名是否都已声明,并针对 `btnInfo` 做专项回归。

### 8.6 静音选择控件(v2.4)

与倍速选择器**同一套架构、同一条纪律**,但**默认值刻意不同**:

| | 倍速选择 | 静音选择 |
|---|---|---|
| 控件 | `<select id="rate">` | `<select id="mute">` |
| 选项来源 | 从播放器菜单**实测**读出档位集 | 固定三项:跟随 / 有声 / 静音 |
| 默认值 | 2x(程序本来就该做的事) | **跟随**(程序一行都不碰) |
| 持久化 | `chrome.storage.local.userRate` | `..muteChoice`(缺省 = 从未选择) |
| 应用时机 | 绑定 / playing / loadedmetadata / 漂移 | 同左(切集后是新的 `<video>`,必须重新应用) |
| 写后校验 | 必需(video.js 会静默回落) | 需要,但只可能是"站点锁定了 muted" |

**为什么默认值差异这么大**:倍速的默认值是"程序职责内的动作",
而静音的默认值一旦写成"不静音",程序就会**主动改页面**:
既改变从未要求过静音功能的老用户行为,又可能踩上"浏览器只允许静音视频自动播放"
→ `play()` 被拒 → 视频起不来。也就是**用一个新功能弄坏了原有功能**。
因此这里用三态 `null / true / false`,把"没被要求的事一行都不改"这条纪律
**编码进类型**里,并用 `test-mute.mjs` 的"写入次数必须为 0"断言钉死。

**面板宽度**:横条从 252px 提到 **360px**。依据是 8 个元素(dot / 标题 /
版本号 / 状态 / 倍速 / 静音 / 开关 / 展开)加 7 个 7px 间距的估算 ——
252px 与 320px 都会把 `overflow:hidden` 的标题裁掉(版本号跟着消失)。
选项文案也压到两个字(跟随 / 有声 / 静音),完整解释放进 `title` 提示与面板"详细"。
**不用 emoji 当标签**:emoji 的渲染宽度随字体变化,会让布局不可预期。

---

## 九、交付清单

```
apps/extension/          MV3 扩展(manifest / background / content / popup / icons)
packages/core/           引擎层:倍速控制、播放状态机(零平台依赖,含单测)
packages/adapters/       站点适配层:选择器与 DOM 工具(含单测)
docs/ARCHITECTURE.md     本文档
run-all-tests.mjs        一条命令跑全部 8 个套件
tools/                   探测脚本、假 DOM 测试台、图标生成、结构不变量检查
```

**运行测试**:`node run-all-tests.mjs`
**加载扩展**:`chrome://extensions` → 开发者模式 → 加载已解压的扩展程序 → 选 `apps/extension`

---

## 十、发布流程

### 10.1 目录结构

```
release/
├─ dsh-autoplay-v1.1/            发布包源目录
│  ├─ README.md                  包内总说明
│  ├─ 安装说明.md                5 步安装(面向完全不懂的人)
│  ├─ 使用说明.md                面板用法 + 常见情况
│  ├─ 免责声明与使用须知.md       风险提示 + 分发者注意事项
│  ├─ 校验信息.txt               SHA256 清单 + "如何自查不上传数据"
│  ├─ verify.mjs                 校验工具(接收方运行)
│  └─ extension/                 扩展本体
└─ dsh-autoplay-v1.1.zip         分发包(约 57 KB)
```

### 10.2 发布版与调试版的差异

**v2.4 起:零差异,所有文件字节级一致。**

早期有一处刻意差异(面板折叠区文案),但那种"发布前手工改两个字"的做法
本身就是事故温床 —— 改了源忘了改发布包,或者反过来。因此 v2.3 把那句文案
直接写进了源版本,`make-release.ps1` 现在只做**复制 + 校验 + 打包**,不做任何改写。
`tools/test-release.mjs` 仍会强制校验两侧字节一致。

### 10.3 版本号必须三处一致

| 位置 | 形式 | 例 |
|---|---|---|
| `manifest.json` | 三段式 | `2.4.0` |
| `content.js` 的 `EXT_VERSION` | 两段式 | `v2.4` |
| 发布包目录名 | 含版本 | `dsh-autoplay-v2.4` |

**版本号是为了解决一个真实痛点**:联调期间曾连续三轮拿到旧版本的日志,
白白浪费排查时间(旧代码与新代码日志相似,极难分辨)。所以现在
面板标题、启动日志、manifest、目录名四处都能看出装的是哪一版。

`test-content-structure.mjs` 里的版本断言刻意**不写死等号**(不写成"必须是 v2.4"),
只断言"两处一致 + 不低于某下限" —— 否则每次升版本都要改测试,
而"每次都要改的断言"很快会被当成噪音忽略掉。

### 10.4 发布流程一条命令

```powershell
powershell -ExecutionPolicy Bypass -File tools\make-release.ps1 -Version 2.4
```

脚本会依次完成五步:**版本号一致性校验 → 生成包内 SHA256 清单 → 打包 zip
→ 生成 zip 自身的 SHA256(供接收方核对下载)→ 解压并运行 verify.mjs 自检**。
任何一步失败都会中止,避免发出错误版本。

> **为什么要有第 4 步**:包内那份 `校验信息.txt` 只有**解压之后**才能用。
> 接收方拿到的只是一个 zip,得先确认"这个 zip 本身没坏、没被替换",
> 否则后面所有校验都建立在不可信的输入上。产物是
> `release\dsh-autoplay-v2.4.zip.sha256.txt`(标准格式:`<hash>  <文件名>`)。

一次完整的发布是三条命令:

```powershell
powershell -ExecutionPolicy Bypass -File tools\sync-current.ps1          # 1. 同步固定加载路径
powershell -ExecutionPolicy Bypass -File tools\make-release.ps1 -Version 2.4  # 2. 打包 + 自检
node run-all-tests.mjs                                                   # 3. 全量回归(含发布包一致性)

### 10.4.1 ⚠️ 加载路径必须固定(一次真实事故)

**事故经过**:开发中把扩展同步到 `release\dsh-autoplay-v1.3\extension`,
用户按那个目录加载到浏览器;下一次升版本时旧目录被删除
(`Remove-Item release\dsh-autoplay-v1.3 -Recurse -Force`),
**Chrome 里的扩展就指向了一个不存在的路径 → content script 完全不注入**。

外部表现是"程序不运行、面板消失",而扩展条目在 `chrome://extensions` 里
**看起来一切正常**(不报错、不显示异常)。排查了很久才想到是"加载路径被删了"。

**教训**:扩展的加载路径一旦被浏览器引用,**就变成了必须长期存在的路径**。
因此必须区分三类目录:

| 目录 | 用途 | 能否删除 |
|---|---|---|
| `apps\extension` | 开发源 | 不能(但内容可随时改) |
| **`release\current\extension`** | **浏览器加载用的固定路径** | **绝对不能删** |
| `release\dsh-autoplay-vX.X\` + `.zip` | 打包中间产物 / 分发用 | 可删,每次重建 |

**同步命令**:

```powershell
powershell -ExecutionPolicy Bypass -File tools\sync-current.ps1
```

它把最新扩展复制到固定路径,并核对版本号,同时生成一份
`README-先看这个.md` 提醒"该加载哪个目录"。

### 10.4.2 PS1 文件必须带 UTF-8 BOM

> ⚠️ **`.ps1` 文件必须带 UTF-8 BOM。**
> Windows PowerShell 5.1 读取 `.ps1` 时默认按 ANSI/GBK 解码;
> 无 BOM 的 UTF-8 中文会被解码成乱码,导致**语法解析失败**。
> (这是真实踩过的坑:`make-release.ps1` 第一版就是这样报错的。)
> 而 `.js` / `.mjs` / `.md` **不要**加 BOM —— Node 与浏览器能处理,但会带来其它麻烦。

### 10.5 发布检查清单

打开发布包前逐项确认(`node run-all-tests.mjs` 会自动检查其中大部分):

- [ ] `node run-all-tests.mjs` 全绿(含发布包一致性套件)
- [ ] `manifest.version` = `content.js` 的 `EXT_VERSION`(前两段)
- [ ] 发布包目录名含版本号
- [ ] 发布版 `content.js` 已包含清理后的面板文案
- [ ] 跑一次 `make-release.ps1`(自动重新生成清单 + 打包 + 自检)
- [ ] 确认发布版无 `console.log`、无网络请求、不含"去学习"点击逻辑

### 10.6 分发的注意事项(重要)

**技术之外的部分,但同样需要遵守**:

1. **不要在应用商店上架。** 这类工具通常违反商店政策,且上架等于公开你的
   实名与付款信息,风险显著放大。直接发压缩包是本项目选定的分发方式。
2. **必须一并提供《免责声明与使用须知》。** 只发扩展文件,接收方无法了解风险。
3. **建议只分享给认识和信任的人**,并在分享时明确:
   - 工具不会替他完成任何任务点/练习题
   - 不要用在考试、测验、有监考的场景
   - 风险由使用者自行承担
4. **明确告知已知限制**:仅支持超星平台、仅视频节点、
   只在**一个具体课程**上做过完整验证 —— 他人课程结构不同时可能遇到未覆盖的情况。

### 10.6 尚未做的部分(诚实声明)

- **登录失效检测**:目前没有专门处理,页面跳登录页时程序会停在等视频状态。
- **多课程队列**:只做"当前节 → 下一节",没有整门课的队列与断点续跑(M3 未做)。
- **打包流程**:`content.js` 是自包含单文件(约 2450 行),内含与 `packages/core`
  重复的逻辑。引入打包器后应改为导入已验证的 core 模块。


/* =============================================================================
 * core/engine/types.ts —— 播放引擎的状态机契约
 * -----------------------------------------------------------------------------
 * 状态机设计原则(全部源自真机事实,不臆想):
 *
 *   1. GUARD_WAIT 是必要状态。
 *      视频结束后必须等几秒再切下一节 —— 站点自己的学习计时/上报逻辑
 *      在 ended 之后还要跑一会儿(这是合规边界的一部分:不抢跑、不跳过)。
 *
 *   2. SKIPPING 是必要状态。
 *      队列里混有文档/测验/直播等非视频节点,probe 不到 video 是正常事件,
 *      不是一个错误。跳过它继续走队列,但要有熔断上限。
 *
 *   3. BLOCKED 是必要状态。
 *      遇到"必须先做测验才能继续"这类节点时,停下并通知人类,
 *      而不是硬闯 —— 这是"辅助工具"和"作弊工具"的分界线。
 *
 *   4. 状态机本身不含任何 DOM / 计时器 / 浏览器 API。
 *      它只输出"事件 + 应执行的命令",副作用由引擎外壳执行。
 *      这样整个状态机可以在纯 Node 里全路径单测,不依赖假 DOM。
 * ========================================================================== */

/** 引擎状态。 */
export type EngineState =
  | 'IDLE'
  | 'RESOLVING'
  | 'PROBING'
  | 'PREPARING'      // 已找到视频,正在应用倍速/恢复进度
  | 'PLAYING'
  | 'VERIFYING_END'  // 疑似播完,做多信号校验(防 ended 误触发)
  | 'GUARD_WAIT'     // 已确认播完,等待站点自然上报完成
  | 'ADVANCING'      // 正在执行"下一节"
  | 'SKIPPING'       // 当前节点不是视频,跳过它
  | 'RECOVERING'     // 卡死/暂停恢复中
  | 'BLOCKED'        // 遇到必须人工介入的节点(测验等)
  | 'COMPLETED';     // 整门课跑完

/** 课程/节点标识。 */
export interface LessonRef {
  /** 站点内唯一 id:knowledgeid / chapterId / 或位置序号。 */
  readonly id: string;
  /** 展示名(章节树里读到的文本),仅用于日志与面板。 */
  readonly title?: string;
  /** 节点类型,探测后确定;未知时为 'unknown'。 */
  readonly kind?: 'video' | 'document' | 'quiz' | 'live' | 'unknown';
}

/** 播放器探测结果。 */
export interface ProbeResult {
  /** 是否有可自动播放的视频。 */
  readonly video: boolean;
  /** 视频时长(秒);直播流为 Infinity,未知为 NaN。 */
  readonly duration: number;
  /** 当前进度(秒)。 */
  readonly currentTime: number;
  /** 是否处于暂停。 */
  readonly paused: boolean;
}

/** 引擎要求外壳执行的动作 —— 引擎不发号施令之外的事。 */
export type EngineCommand =
  | { kind: 'probe' }
  | { kind: 'prepare'; rate: number }      // 应用倍速(与播放同属真实播放操作)
  | { kind: 'play' }
  | { kind: 'verify-end' }
  | { kind: 'wait'; ms: number; reason: 'guard' | 'retry' }
  | { kind: 'advance' }
  | { kind: 'skip' }
  | { kind: 'recover' }                    // 卡死恢复:play → load 重试序列
  | { kind: 'notify'; title: string; body: string }
  | { kind: 'stop'; reason: string };

/** 外壳向引擎报告的事件。 */
export type EngineEvent =
  | { kind: 'start' }
  | { kind: 'probe-result'; result: ProbeResult }
  | { kind: 'prepared'; ok: boolean; rate: number | null; reason?: string }
  | { kind: 'playing' }
  | { kind: 'ended-signal'; at: number; duration: number }
  | { kind: 'stalled'; at: number; forMs: number }
  | { kind: 'verify-result'; confirmed: boolean }
  | { kind: 'guard-elapsed' }
  | { kind: 'advance-result'; outcome: 'advanced' | 'course-end' | 'blocked'; ref?: LessonRef; reason?: string }
  | { kind: 'skip-done' }
  | { kind: 'recover-done'; ok: boolean; reason?: string }
  | { kind: 'stop' };

/** 状态迁移日志条目(可观测性的基础)。 */
export interface TransitionLog {
  readonly ts: number;
  readonly from: EngineState;
  readonly to: EngineState;
  readonly trigger: string;
  readonly detail?: string;
}

/** 引擎配置。 */
export interface EngineConfig {
  /** 播完后等待站点自然上报的时长(ms)。真机依据:上报心跳周期约 60s,
   *  但 ended 后立即切页历史上曾导致进度没被记上,留 3s 缓冲。 */
  guardWaitMs?: number;
  /** 卡死判定:currentTime 停滞超过该时长(ms)。 */
  stallThresholdMs?: number;
  /** 恢复重试上限。 */
  maxRecoveries?: number;
  /** 连续跳过非视频节点的熔断上限。 */
  maxSkips?: number;
}

export const DEFAULT_CONFIG: Required<EngineConfig> = {
  guardWaitMs: 3000,
  stallThresholdMs: 8000,
  maxRecoveries: 3,
  maxSkips: 5,
};

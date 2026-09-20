/* =============================================================================
 * core/engine/playback-engine.ts —— 自动播放状态机
 * -----------------------------------------------------------------------------
 * 纯逻辑、零副作用:不碰 DOM、不碰计时器、不碰浏览器 API。
 * 外壳(extension content script)负责:
 *   - 执行引擎给出的 EngineCommand
 *   - 把真实世界的事件(ended / stalled / 计时到点)报告给引擎
 *   - 把 TransitionLog 交给日志层
 *
 * 这让"2 小时课程 → 结束 → 等待 → 下一节 → 课程结束"的完整路径
 * 可以在纯 Node 里毫秒级跑完 —— 这也是测试策略能落地的地基。
 * ========================================================================== */

import type {
  EngineCommand, EngineConfig, EngineEvent, EngineState,
  LessonRef, ProbeResult, TransitionLog,
} from './types.ts';
import { DEFAULT_CONFIG } from './types.ts';

export interface EngineSnapshot {
  readonly state: EngineState;
  readonly currentLesson: LessonRef | null;
  readonly rate: number | null;
  readonly skips: number;
  readonly recoveries: number;
  readonly logs: readonly TransitionLog[];
}

export class PlaybackEngine {
  private cfg: Required<EngineConfig>;
  private state: EngineState = 'IDLE';
  private lesson: LessonRef | null = null;
  private rate: number | null = null;
  private skips = 0;
  private recoveries = 0;
  private logs: TransitionLog[] = [];
  private pending: EngineCommand[] = [];

  /** 多信号结束校验的中间数据。 */
  private endSignals = 0;
  private lastProbe: ProbeResult | null = null;

  constructor(config: EngineConfig = {}) {
    this.cfg = { ...DEFAULT_CONFIG, ...config };
  }

  get snapshot(): EngineSnapshot {
    return {
      state: this.state,
      currentLesson: this.lesson,
      rate: this.rate,
      skips: this.skips,
      recoveries: this.recoveries,
      logs: [...this.logs],
    };
  }

  /** 喂入一个事件,返回引擎要求执行的命令列表(可能为空)。 */
  handle(event: EngineEvent): EngineCommand[] {
    this.pending = [];
    this.transition(event);
    return this.pending;
  }

  /* ---------------- 迁移表(显式写法,不用库:可读性 > 简洁) ---------------- */

  private transition(ev: EngineEvent): void {
    switch (this.state) {
      case 'IDLE':
        if (ev.kind === 'start') this.goto('RESOLVING', ev, { cmd: { kind: 'probe' } });
        break;

      case 'RESOLVING':
        if (ev.kind === 'probe-result') {
          this.lastProbe = ev.result;
          if (ev.result.video) {
            this.skips = 0;                        // 找到视频,跳过计数清零
            this.goto('PREPARING', ev, {
              cmd: { kind: 'prepare', rate: this.rate ?? 2 },
            });
          } else {
            this.goto('SKIPPING', ev, { cmd: { kind: 'skip' } });
          }
        }
        break;

      case 'PREPARING':
        if (ev.kind === 'prepared') {
          this.rate = ev.rate;
          if (ev.ok) this.goto('PLAYING', ev, { cmd: { kind: 'play' } });
          else {
            // 倍速应用失败但视频仍可播:降级到 1x 继续,不阻塞流程
            this.rate = 1;
            this.goto('PLAYING', ev, { cmd: { kind: 'play' } }, 'rate degraded to 1x');
          }
        }
        break;

      case 'PLAYING':
        if (ev.kind === 'ended-signal') {
          this.endSignals++;
          const nearEnd = ev.at >= ev.duration - 1.0;
          if (nearEnd) this.goto('VERIFYING_END', ev, { cmd: { kind: 'verify-end' } });
        } else if (ev.kind === 'stalled' && ev.forMs >= this.cfg.stallThresholdMs) {
          this.goto('RECOVERING', ev, { cmd: { kind: 'recover' } }, `stalled ${ev.forMs}ms`);
        } else if (ev.kind === 'stop') {
          this.goto('IDLE', ev, { cmd: { kind: 'stop', reason: 'external-stop' } });
        }
        break;

      case 'VERIFYING_END':
        if (ev.kind === 'verify-result') {
          if (ev.confirmed) {
            this.endSignals = 0;
            this.goto('GUARD_WAIT', ev, {
              cmd: { kind: 'wait', ms: this.cfg.guardWaitMs, reason: 'guard' },
            });
          } else {
            this.goto('PLAYING', ev, {}, 'end signal rejected');
          }
        }
        break;

      case 'GUARD_WAIT':
        if (ev.kind === 'guard-elapsed') {
          this.goto('ADVANCING', ev, { cmd: { kind: 'advance' } });
        }
        break;

      case 'ADVANCING':
        if (ev.kind === 'advance-result') {
          switch (ev.outcome) {
            case 'advanced':
              this.lesson = ev.ref ?? this.lesson;
              this.goto('RESOLVING', ev, { cmd: { kind: 'probe' } });
              break;
            case 'course-end':
              this.goto('COMPLETED', ev, {
                cmd: { kind: 'notify', title: '网课自动播放', body: '课程已全部完成' },
              });
              break;
            case 'blocked':
              this.goto('BLOCKED', ev, {
                cmd: { kind: 'notify', title: '需要人工处理', body: ev.reason ?? '下一节被锁定' },
              }, ev.reason ?? 'blocked');
              break;
          }
        }
        break;

      case 'SKIPPING':
        if (ev.kind === 'skip-done') {
          this.skips++;
          if (this.skips >= this.cfg.maxSkips) {
            this.goto('BLOCKED', ev, {
              cmd: {
                kind: 'notify',
                title: '连续跳过过多',
                body: `已连续跳过 ${this.skips} 个非视频节点,疑似解析错乱,已暂停`,
              },
            }, 'skip budget exhausted');
          } else {
            this.goto('ADVANCING', ev, { cmd: { kind: 'advance' } });
          }
        }
        break;

      case 'RECOVERING':
        if (ev.kind === 'recover-done') {
          if (ev.ok) {
            this.recoveries = 0;
            this.goto('PREPARING', ev, {
              cmd: { kind: 'prepare', rate: this.rate ?? 2 },
            }, 'recovered');
          } else {
            this.recoveries++;
            if (this.recoveries >= this.cfg.maxRecoveries) {
              this.goto('BLOCKED', ev, {
                cmd: {
                  kind: 'notify',
                  title: '播放卡死无法恢复',
                  body: ev.reason ?? `连续 ${this.recoveries} 次恢复失败`,
                },
              }, 'recovery budget exhausted');
            } else {
              this.goto('RECOVERING', ev, { cmd: { kind: 'recover' } }, `retry ${this.recoveries}`);
            }
          }
        }
        break;

      case 'BLOCKED':
      case 'COMPLETED':
        // 终态:除非显式 stop,否则不再响应
        break;
    }
  }

  /* ---------------- 工具 ---------------- */

  private goto(
    to: EngineState,
    trigger: EngineEvent,
    extra: { cmd?: EngineCommand; detail?: string } = {},
    extraDetail?: string
  ): void {
    const from = this.state;
    this.state = to;
    if (extra.cmd) this.pending.push(extra.cmd);
    this.logs.push({
      ts: Date.now(),
      from,
      to,
      trigger: trigger.kind,
      detail: extra.detail ?? extraDetail,
    });
  }
}

/** 便捷工厂:构造一个已就绪的引擎,并注入首个命令。 */
export function createEngine(config: EngineConfig = {}): PlaybackEngine {
  return new PlaybackEngine(config);
}

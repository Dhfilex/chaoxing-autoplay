/* =============================================================================
 * core/engine/speed-controller.ts —— 倍速控制
 * -----------------------------------------------------------------------------
 * 核心行为由超星真机数据决定,而不是通用假设:
 *
 *   A. 只从"档位集合"里取值,绝不写任意数。
 *      原因:video.js 对超范围值回落到 1x(want=16 → got=1)。若允许写任意值,
 *      一次边界情况就会把课程静默降成 1x,而调用方还以为设成功了。
 *
 *   B. 写入后必须校验(read() === 写入值)。
 *      原因:写入可能被 Element 已分离、或播放器内部状态拒绝。校验失败即降级,
 *      而不是"相信它成功了"。
 *
 *   C. 失败时按档位降级(2 → 1.5 → 1.25 → 1),每档都校验。
 *      原因:档位是离散的,降级要落在真实存在的档位上。
 *
 *   D. 不实现 ratechange 自愈回路。
 *      原因:实测属性未被播放器重写、原值可精确还原,没有脚本在抢控制权。
 *      过度自愈会引入无谓的写入抖动,反而可能被站点判定为异常行为。
 *      但保留一个廉价的"漂移复核"(reassert),因为切清晰度/切集时播放器会重建实例。
 * ========================================================================== */

import type { RateApplyResult, RateSink, VideoCapability } from '../types/video.ts';
import { nextLowerRate, pickFastest } from '../types/video.ts';

/** 默认倍速上限 —— 2.0 是超星实测上限,也是"真实播放"这条红线的安全边界。 */
export const DEFAULT_RATE_CEILING = 2.0;

export interface SpeedControllerOptions {
  /** 策略上限。最终倍速 = min(档位里 <= ceiling 的最大值)。 */
  ceiling?: number;
  /** 设为 false 时不改 preservesPitch(某些站点靠它做音轨处理)。 */
  preservePitch?: boolean;
}

export interface ApplyOptions {
  /** 期望倍速。默认取能力上限。 */
  desired?: number;
  /** 校验写入是否生效的等待时间(毫秒)。 */
  verifyDelayMs?: number;
}

export class SpeedController {
  private readonly sink: RateSink;
  private readonly ceiling: number;
  private readonly preservePitch: boolean;
  private capability: VideoCapability | null = null;
  private lastApplied: number | null = null;

  constructor(sink: RateSink, capability: VideoCapability, opts: SpeedControllerOptions = {}) {
    this.sink = sink;
    this.ceiling = opts.ceiling ?? capability.ceiling ?? DEFAULT_RATE_CEILING;
    this.preservePitch = opts.preservePitch !== false;
    // 能力与策略一起收敛:支持档位按 ceiling 过滤,并确保结果只含 > 0 的档位
    const allowed = capability.supportedRates.filter((r) => r > 0 && r <= this.ceiling);
    this.capability = {
      supportedRates: Object.freeze([...allowed].sort((a, b) => a - b)),
      ceiling: this.ceiling,
      source: capability.source,
    };
  }

  /** 当前生效的倍速(未应用过则为 null)。 */
  get appliedRate(): number | null {
    return this.lastApplied;
  }

  /** 收敛后的能力信息(已被 ceiling 过滤)。 */
  get effectiveCapability(): VideoCapability {
    return this.capability as VideoCapability;
  }

  /** 策略允许的最快档位;若一个档位都不可用则为 null。 */
  get fastestAllowed(): number | null {
    return pickFastest(this.capability!.supportedRates, this.ceiling);
  }

  /**
   * 应用倍速。会先尝试最快档位,失败则按档位降级,每一步都校验。
   * 永不抛异常 —— 失败通过返回值表达,由引擎决定是否重试/熔断。
   */
  async apply(opts: ApplyOptions = {}): Promise<RateApplyResult> {
    const rates = this.capability!.supportedRates;
    if (!rates.length) {
      return {
        applied: null, desired: opts.desired ?? this.ceiling, tried: [],
        degraded: true, reason: 'no-capability',
      };
    }

    const desired = opts.desired ?? this.fastestAllowed ?? rates[rates.length - 1];
    const tried: number[] = [];
    let target: number | null = desired;

    while (target !== null) {
      tried.push(target);
      const ok = await this.tryWrite(target, opts.verifyDelayMs ?? 0);
      if (ok) {
        this.lastApplied = target;
        return { applied: target, desired, tried, degraded: target !== desired };
      }
      target = nextLowerRate(rates, target);
    }

    return { applied: null, desired, tried, degraded: true, reason: 'all-rejected' };
  }

  /**
   * 漂移复核:在 loadedmetadata / playing 等时刻调用。
   * 只在"当前值与我们上次设定值不一致"时才重写 —— 这是廉价且必要的,
   * 因为切清晰度或切集会让播放器重建实例并重置倍速。
   */
  async reassert(verifyDelayMs = 0): Promise<RateApplyResult | null> {
    if (this.lastApplied === null) return null;
    if (!this.sink.isAlive()) {
      return { applied: null, desired: this.lastApplied, tried: [], degraded: true, reason: 'element-detached' };
    }
    if (this.sink.read() === this.lastApplied) return null;   // 无需干预
    return this.apply({ desired: this.lastApplied, verifyDelayMs });
  }

  /** 单次写入 + 校验。 */
  private async tryWrite(rate: number, verifyDelayMs: number): Promise<boolean> {
    if (!this.sink.isAlive()) return false;
    try {
      this.sink.write(rate);
      if (this.preservePitch) this.setPreservePitch();
      if (verifyDelayMs > 0) {
        await new Promise((r) => setTimeout(r, verifyDelayMs));
      }
      return this.sink.read() === rate;
    } catch {
      return false;
    }
  }

  private setPreservePitch(): void {
    const el = (this.sink as { element?: HTMLMediaElement }).element;
    if (!el) return;
    try {
      // 标准属性 + 旧版 webkit 前缀,两者都设以免某一路径失效
      if ('preservesPitch' in el) el.preservesPitch = true;
      const legacy = el as unknown as { webkitPreservesPitch?: boolean };
      if ('webkitPreservesPitch' in el) legacy.webkitPreservesPitch = true;
    } catch {
      /* 某些实现不允许设置,忽略即可 —— 不影响倍速本身 */
    }
  }
}

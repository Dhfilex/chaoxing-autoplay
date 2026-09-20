/* =============================================================================
 * core/types/video.ts —— 播放器能力与倍速相关的领域类型
 * -----------------------------------------------------------------------------
 * 设计约束(全部来自超星真机探测数据,不是猜的):
 *   1. 倍速档位是**离散集合**,不是连续区间:
 *      实测 supportedRates = [0.5, 1, 1.25, 1.5, 2]
 *   2. video.js 对**超出档位**的写入会回落到 1x,而不是夹取到最近档位:
 *      实测 want=2.5 → got=1,want=16 → got=1
 *      => 绝不能"先随便写一个值再读回来用",否则会被静默降到 1x。
 *   3. 写入后没有任何脚本回滚(实测 restoredToOrig = true,属性未被重写)
 *      => 不需要 ratechange 自愈回路,只需写入后校验一次。
 * ========================================================================== */

/** 播放器支持的倍速信息。 */
export interface VideoCapability {
  /** 播放器实际接受的档位,升序。空数组表示不支持倍速。 */
  readonly supportedRates: readonly number[];
  /** 策略允许的上限(来自配置,默认 2.0),已与 supportedRates 取过交集。 */
  readonly ceiling: number;
  /** 档位来源,用于排障:
   *   ui-menu  = 从播放器 UI 档位菜单读出(最权威)
   *   probe    = 通过逐个试探写入得到
   *   none     = 播放器不支持倍速 */
  readonly source: 'ui-menu' | 'probe' | 'none';
}

/** 倍速应用结果 —— 让"降级"成为一等公民,而不是静默失败。 */
export interface RateApplyResult {
  /** 最终生效的倍速;null 表示全部档位都失败。 */
  readonly applied: number | null;
  /** 原本期望的倍速。 */
  readonly desired: number;
  /** 尝试过的档位(降级路径),按尝试顺序。 */
  readonly tried: readonly number[];
  /** 是否需要降级(即 applied !== desired)。 */
  readonly degraded: boolean;
  /** 应用失败的原因,便于日志与熔断统计。 */
  readonly reason?: 'no-capability' | 'all-rejected' | 'element-detached';
}

/** 倍速控制器对外暴露的最小接口 —— 便于在测试里注入替身。 */
export interface RateSink {
  /** 写入倍速。返回是否写入成功(不保证真的生效,生效由 resolveRate 校验)。 */
  write(rate: number): void;
  /** 读回当前倍速,用于校验写入是否真的生效。 */
  read(): number;
  /** 是否仍然可用(元素被移除后应返回 false)。 */
  isAlive(): boolean;
}

/** 从一组候选倍速里挑出"策略允许的最快档位"。 */
export function pickFastest(
  supportedRates: readonly number[],
  ceiling: number
): number | null {
  const allowed = supportedRates.filter((r) => r <= ceiling && r > 0);
  if (!allowed.length) return null;
  return allowed.reduce((a, b) => (b > a ? b : a));
}

/** 按档位降级:给出"不超过 target 的下一档"。用于设定失败时退而求其次。 */
export function nextLowerRate(
  supportedRates: readonly number[],
  target: number
): number | null {
  const lower = supportedRates.filter((r) => r < target && r > 0);
  if (!lower.length) return null;
  return lower.reduce((a, b) => (b > a ? b : a));
}

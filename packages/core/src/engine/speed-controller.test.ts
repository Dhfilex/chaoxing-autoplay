/* =============================================================================
 * core/engine/speed-controller.test.ts —— 倍速控制的单元测试
 * -----------------------------------------------------------------------------
 * 运行方式: node packages/core/src/engine/speed-controller.test.ts
 * (Node 24 原生剥离 TypeScript 类型,无需 tsc / ts-node / vitest)
 *
 * 测试用的假播放器刻意复刻**超星真机的写入语义**,这是本文件最重要的部分:
 *   档位集合       = [0.5, 1, 1.25, 1.5, 2]
 *   超范围写入行为 = 回落到 1x(不是夹取到最近档位)—— 实测 want=16 → got=1
 * 早期我用"夹取到最近档位"的假播放器做过测试,它让一个错误的判定逻辑全绿,
 * 直到拿真机数据才发现。所以这里的每个假实现都标注它模拟的是哪一种真实行为。
 * ========================================================================== */

import { SpeedController, DEFAULT_RATE_CEILING } from './speed-controller.ts';
import type { RateSink, VideoCapability } from '../types/video.ts';

/* ---------- 极简断言 ---------- */
let passed = 0;
const failures: string[] = [];

function check(name: string, cond: boolean, detail = ''): void {
  if (cond) { passed++; console.log('  PASS  ' + name); }
  else { failures.push(name + (detail ? '  → ' + detail : '')); console.log('  FAIL  ' + name + (detail ? '  → ' + detail : '')); }
}

/* ---------- 假播放器:超星真机语义 ---------- */
const REAL_RATES = [0.5, 1, 1.25, 1.5, 2];

interface FakeOpts {
  /** 支持的档位;默认用超星真机档位 */
  rates?: number[];
  /** 超范围写入的回落值;null 表示"就近夹取到边界" */
  fallbackTo?: number | null;
  /** 忽略所有写入(模拟元素已分离 / 播放器拒绝一切) */
  rejectAll?: boolean;
  /** 写入后是否立刻被改回某个值(模拟真回滚) */
  rollbackTo?: number | null;
}

function makeSink(opts: FakeOpts = {}): RateSink & { writes: number[]; element: Record<string, unknown>; rate: number } {
  const rates = opts.rates ?? REAL_RATES;
  const max = Math.max(...rates);
  const min = Math.min(...rates);
  const fallbackTo = opts.fallbackTo === undefined ? 1 : opts.fallbackTo;

  const self = {
    rate: 1,
    writes: [] as number[],
    element: { preservesPitch: false } as Record<string, unknown>,
    isAlive: () => !opts.rejectAll,
    read(): number { return this.rate; },
    write(r: number): void {
      this.writes.push(r);
      if (opts.rejectAll) return;
      if (opts.rollbackTo !== undefined && opts.rollbackTo !== null) {
        this.rate = opts.rollbackTo;
        return;
      }
      const inRange = r >= min && r <= max;
      if (inRange) { this.rate = r; return; }
      // 关键:真机 video.js 落到 1,而不是夹到 max
      this.rate = fallbackTo === null ? Math.min(Math.max(r, min), max) : fallbackTo;
    },
  };
  return self as unknown as RateSink & { writes: number[]; element: Record<string, unknown>; rate: number };
}

function cap(rates: number[] = REAL_RATES, source: VideoCapability['source'] = 'probe'): VideoCapability {
  return { supportedRates: rates, ceiling: DEFAULT_RATE_CEILING, source };
}

/* ======================= 用例 ======================= */

console.log('\n=== 1. 最快档位选择(策略上限与档位集取交集)===');
{
  const sink = makeSink();
  const c = new SpeedController(sink, cap());
  check('fastestAllowed = 2', c.fastestAllowed === 2, 'got=' + c.fastestAllowed);

  const c2 = new SpeedController(makeSink(), cap(), { ceiling: 1.5 });
  check('ceiling=1.5 时降档到 1.5', c2.fastestAllowed === 1.5, 'got=' + c2.fastestAllowed);

  const c3 = new SpeedController(makeSink(), cap(), { ceiling: 1.1 });
  check('ceiling=1.1 时降到 1(档位离散)', c3.fastestAllowed === 1, 'got=' + c3.fastestAllowed);

  const c4 = new SpeedController(makeSink(), cap([], 'none'));
  check('无档位时 fastestAllowed = null', c4.fastestAllowed === null, 'got=' + c4.fastestAllowed);
}

console.log('\n=== 2. 应用最快倍速(超星真机场景)===');
{
  const sink = makeSink();
  const c = new SpeedController(sink, cap());
  const r = await c.apply();
  check('applied = 2', r.applied === 2, 'got=' + r.applied);
  check('未降级', r.degraded === false, 'degraded=' + r.degraded);
  check('只写过一次', sink.writes.length === 1, 'writes=' + JSON.stringify(sink.writes));
  check('写入的正是 2', sink.writes[0] === 2, 'got=' + sink.writes[0]);
  check('实际生效为 2', sink.rate === 2, 'got=' + sink.rate);
  check('preservesPitch 被设为 true', sink.element.preservesPitch === true,
        'got=' + sink.element.preservesPitch + '(需 element 可写才生效)');
}

console.log('\n=== 3. 绝不写超范围值(video.js 会回落到 1x 的坑)===');
{
  const sink = makeSink();
  const c = new SpeedController(sink, cap(), { ceiling: 16 });
  const r = await c.apply();
  check('即便 ceiling=16 也只写档位集内的 2', r.applied === 2, 'got=' + r.applied);
  check('没有写过 16/3/4 这类超范围值',
        !sink.writes.some((w) => w > 2), 'writes=' + JSON.stringify(sink.writes));
  check('倍速没有被静默降到 1x', sink.rate === 2, 'got=' + sink.rate);
}

console.log('\n=== 4. 写入失败时按档位降级 ===');
{
  // 模拟"只接受 <=1.5"的播放器:写入 2 会落到 1(真机 video.js 语义)
  const sink = makeSink({ rates: [0.5, 1, 1.25, 1.5, 2] });
  const c = new SpeedController(sink, cap([0.5, 1, 1.25, 1.5, 2]));
  // 人为让 2x 写入失败:用 rollbackTo 为 null 但 rejectAll 不行(那会全失败),
  // 因此这里改为仅对 2 生效的拒绝,通过包装 sink 实现
  const gated: RateSink = {
    write(r) { if (r === 2) return; sink.write(r); },
    read: () => sink.read(),
    isAlive: () => true,
  };
  const c2 = new SpeedController(gated, cap());
  const r = await c2.apply();
  check('降级到 1.5', r.applied === 1.5, 'got=' + r.applied);
  check('标记为 degraded', r.degraded === true);
  check('尝试路径为 [2, 1.5]', JSON.stringify(r.tried) === '[2,1.5]',
        'tried=' + JSON.stringify(r.tried));
  check('最终生效 1.5', sink.rate === 1.5, 'got=' + sink.rate);
}

console.log('\n=== 5. 全部档位被拒 → 明确失败,不静默降级 ===');
{
  const sink = makeSink({ rejectAll: true });
  const c = new SpeedController(sink, cap());
  const r = await c.apply();
  check('applied = null', r.applied === null, 'got=' + r.applied);
  check('reason = all-rejected', r.reason === 'all-rejected', 'got=' + r.reason);
  check('degraded = true', r.degraded === true);
  check('尝试了全部 5 个档位', r.tried.length === 5, 'tried=' + JSON.stringify(r.tried));
}

console.log('\n=== 6. 不支持倍速 → no-capability,不抛异常 ===');
{
  const c = new SpeedController(makeSink(), cap([], 'none'));
  const r = await c.apply();
  check('applied = null', r.applied === null, 'got=' + r.applied);
  check('reason = no-capability', r.reason === 'no-capability', 'got=' + r.reason);
  check('tried 为空', r.tried.length === 0);
}

console.log('\n=== 7. 漂移复核 reassert ===');
{
  // 场景:设过 2x 之后播放器重建实例(切清晰度),倍速被重置为 1
  const sink = makeSink();
  const c = new SpeedController(sink, cap());
  await c.apply();
  check('首次应用后为 2', sink.rate === 2, 'got=' + sink.rate);

  sink.rate = 1;                              // 模拟播放器重置
  const writesBefore = sink.writes.length;
  const r = await c.reassert();
  check('检测到漂移并重设', sink.rate === 2, 'got=' + sink.rate);
  check('reassert 返回了结果', r !== null && r!.applied === 2,
        'got=' + (r ? r.applied : 'null'));
  check('确实发生了一次新写入', sink.writes.length === writesBefore + 1,
        'before=' + writesBefore + ' after=' + sink.writes.length);

  // 再调一次:值已经正确,不应产生多余写入(避免无谓抖动)
  const writesBefore2 = sink.writes.length;
  const r2 = await c.reassert();
  check('值正确时不做任何写入', r2 === null, 'got=' + JSON.stringify(r2));
  check('写入次数未增加', sink.writes.length === writesBefore2,
        'before=' + writesBefore2 + ' after=' + sink.writes.length);
}

console.log('\n=== 8. 未应用过倍速时 reassert 不动作 ===');
{
  const sink = makeSink();
  const c = new SpeedController(sink, cap());
  const r = await c.reassert();
  check('返回 null', r === null, 'got=' + JSON.stringify(r));
  check('没有任何写入', sink.writes.length === 0, 'writes=' + JSON.stringify(sink.writes));
}

console.log('\n=== 9. 元素已分离 → element-detached,不抛异常 ===');
{
  const sink = makeSink();
  const c = new SpeedController(sink, cap());
  await c.apply();
  (sink as unknown as { isAlive: () => boolean }).isAlive = () => false;
  const r = await c.reassert();
  check('reason = element-detached', r !== null && r!.reason === 'element-detached',
        'got=' + JSON.stringify(r));
}

console.log('\n=== 10a. 真回滚型播放器:降级链如实收敛到回滚值 ===');
{
  /* 设什么都被改回 1 —— 但 1 本身也是合法档位,所以降级链会一路走到 1 并"成功"。
   * 这正是正确行为:倍速确实被设成了 1x,且如实标记为 degraded。
   * 关键断言不是"必须失败",而是"不能谎报成 2x"。
   * (10b 会说明为什么"回滚值不在档位集里"才是彻底失败的情形。) */
  const sink = makeSink({ rollbackTo: 1 });
  const c = new SpeedController(sink, cap());
  const r = await c.apply();
  check('不会谎报成 2x', r.applied !== 2, 'got=' + r.applied);
  check('如实收敛到 1x', r.applied === 1, 'got=' + r.applied);
  check('标记为降级', r.degraded === true);
  check('降级路径为 [2,1.5,1.25,1]', JSON.stringify(r.tried) === '[2,1.5,1.25,1]',
        'tried=' + JSON.stringify(r.tried));
  check('实际生效值就是 1', sink.rate === 1, 'got=' + sink.rate);
}

console.log('\n=== 10b. 回滚值不在档位集内 → 彻底失败,不得谎报成功 ===');
{
  // 回滚到 1.75:它不在超星档位集 [0.5,1,1.25,1.5,2] 里,因此任何写入都对不上,
  // 这才是"校验能真正发挥作用"的情形。
  const sink = makeSink({ rollbackTo: 1.75 });
  const c = new SpeedController(sink, cap());
  const r = await c.apply();
  check('applied = null(全部档位都对不上)', r.applied === null, 'got=' + r.applied);
  check('reason = all-rejected', r.reason === 'all-rejected', 'got=' + r.reason);
  check('appliedRate 保持 null,未记录伪成功', c.appliedRate === null,
        'appliedRate=' + c.appliedRate);
  check('尝试了全部 5 个档位', r.tried.length === 5, 'tried=' + JSON.stringify(r.tried));
}

console.log('\n=== 10c. 回滚目标恰等于期望值:校验的固有局限(已知并记录)===');
{
  /* 必须显式记录的局限:若播放器固定回滚到 2,而我们要的也是 2,
   * 单次写入校验无法分辨"我们设成功了"还是"它本来就是 2"。
   * 影响评估:此情形下最终倍速恰好等于目标,用户目标已达成,无实际危害。
   * 应对:reassert 在值被重置时能纠正回来。 */
  const sink = makeSink({ rollbackTo: 2 });
  const c = new SpeedController(sink, cap());
  const r = await c.apply();
  check('此情形判定为成功(符合预期)', r.applied === 2, 'got=' + r.applied);
  check('最终倍速确实等于目标 2', sink.rate === 2, 'got=' + sink.rate);

  sink.rate = 1;
  const r2 = await c.reassert();
  check('漂移后 reassert 能纠正回 2', sink.rate === 2, 'got=' + sink.rate);
  check('reassert 报告了纠正结果', r2 !== null && r2!.applied === 2,
        'got=' + (r2 ? r2.applied : 'null'));
}

console.log('\n=== 10d. 回滚到中间档位:降级路径应逐档尝试并对上 ===');
{
  const sink = makeSink({ rollbackTo: 1.25 });
  const c = new SpeedController(sink, cap());
  const r = await c.apply();
  check('最终落到 1.25', r.applied === 1.25, 'got=' + r.applied);
  check('标记为降级', r.degraded === true);
  check('尝试路径为 [2,1.5,1.25]', JSON.stringify(r.tried) === '[2,1.5,1.25]',
        'tried=' + JSON.stringify(r.tried));
}

/* ======================= 汇总 ======================= */
console.log('\n' + '='.repeat(52));
console.log('通过 ' + passed + ' 项,失败 ' + failures.length + ' 项');
if (failures.length) {
  console.log('\n失败明细:');
  failures.forEach((f) => console.log('  - ' + f));
}
console.log('='.repeat(52));
process.exit(failures.length ? 1 : 0);

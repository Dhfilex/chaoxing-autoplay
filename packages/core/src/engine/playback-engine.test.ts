/* =============================================================================
 * core/engine/playback-engine.test.ts —— 状态机全路径测试
 * -----------------------------------------------------------------------------
 * 运行: node packages/core/src/engine/playback-engine.test.ts
 *
 * 这些用例覆盖的是"无人值守"场景下状态机的所有决策分支,
 * 全部在纯 Node 中运行(不依赖假 DOM,也不依赖真实时间 —— 事件是直接喂入的)。
 * ========================================================================== */

import { PlaybackEngine } from './playback-engine.ts';
import type { EngineCommand, EngineEvent, EngineSnapshot } from './types.ts';

/* ---------- 断言 ---------- */
let passed = 0;
const failures: string[] = [];
function check(name: string, cond: boolean, detail = ''): void {
  if (cond) { passed++; console.log('  PASS  ' + name); }
  else { failures.push(name + (detail ? '  → ' + detail : '')); console.log('  FAIL  ' + name + (detail ? '  → ' + detail : '')); }
}

/* ---------- 工具 ---------- */
function drive(engine: PlaybackEngine, event: EngineEvent): EngineCommand[] {
  return engine.handle(event);
}

const videoProbe = { video: true, duration: 862, currentTime: 0, paused: true };
const docProbe = { video: false, duration: NaN, currentTime: 0, paused: true };

function stateOf(e: PlaybackEngine): EngineSnapshot['state'] {
  return e.snapshot.state;
}

/* ======================= 用例 ======================= */

console.log('\n=== 1. 正常全流程:开始 → 播放 → 结束 → 等待 → 下一节 → 完成 ===');
{
  const e = new PlaybackEngine();
  check('初始 IDLE', stateOf(e) === 'IDLE');

  let cmds = drive(e, { kind: 'start' });
  check('start → RESOLVING + probe', stateOf(e) === 'RESOLVING' &&
        cmds.some((c) => c.kind === 'probe'));

  cmds = drive(e, { kind: 'probe-result', result: videoProbe });
  check('probe(有视频) → PREPARING + prepare(rate 2)', stateOf(e) === 'PREPARING' &&
        cmds.some((c) => c.kind === 'prepare' && c.rate === 2),
        'cmds=' + JSON.stringify(cmds));

  cmds = drive(e, { kind: 'prepared', ok: true, rate: 2 });
  check('prepared → PLAYING + play', stateOf(e) === 'PLAYING' &&
        cmds.some((c) => c.kind === 'play'));

  // 提前结束信号(还没到结尾):应被忽略,留在 PLAYING
  drive(e, { kind: 'ended-signal', at: 100, duration: 862 });
  check('未到结尾的 ended-signal 不触发校验', stateOf(e) === 'PLAYING');

  // 真正的结尾信号
  cmds = drive(e, { kind: 'ended-signal', at: 861.5, duration: 862 });
  check('结尾信号 → VERIFYING_END + verify-end', stateOf(e) === 'VERIFYING_END' &&
        cmds.some((c) => c.kind === 'verify-end'));

  cmds = drive(e, { kind: 'verify-result', confirmed: true });
  check('确认结束 → GUARD_WAIT + 等待命令', stateOf(e) === 'GUARD_WAIT' &&
        cmds.some((c) => c.kind === 'wait' && c.reason === 'guard' && c.ms === 3000));

  cmds = drive(e, { kind: 'guard-elapsed' });
  check('等待结束 → ADVANCING + advance', stateOf(e) === 'ADVANCING' &&
        cmds.some((c) => c.kind === 'advance'));

  cmds = drive(e, { kind: 'advance-result', outcome: 'advanced', ref: { id: 'next-1', title: '2.2' } });
  check('切换成功 → 回到 RESOLVING 继续探测', stateOf(e) === 'RESOLVING' &&
        cmds.some((c) => c.kind === 'probe'));
  check('lesson 引用已更新', e.snapshot.currentLesson?.id === 'next-1');

  // 最后一节:advance 返回 course-end
  drive(e, { kind: 'probe-result', result: videoProbe });
  drive(e, { kind: 'prepared', ok: true, rate: 2 });
  drive(e, { kind: 'ended-signal', at: 861.5, duration: 862 });
  drive(e, { kind: 'verify-result', confirmed: true });
  drive(e, { kind: 'guard-elapsed' });
  cmds = drive(e, { kind: 'advance-result', outcome: 'course-end' });
  check('课程结束 → COMPLETED + notify', stateOf(e) === 'COMPLETED' &&
        cmds.some((c) => c.kind === 'notify'));
}

console.log('\n=== 2. 假结束信号被拒绝后回到播放 ===');
{
  const e = new PlaybackEngine();
  drive(e, { kind: 'start' });
  drive(e, { kind: 'probe-result', result: videoProbe });
  drive(e, { kind: 'prepared', ok: true, rate: 2 });
  drive(e, { kind: 'ended-signal', at: 861.5, duration: 862 });
  const cmds = drive(e, { kind: 'verify-result', confirmed: false });
  check('校验失败 → 回到 PLAYING', stateOf(e) === 'PLAYING');
  check('不产生等待命令', !cmds.some((c) => c.kind === 'wait'), 'cmds=' + JSON.stringify(cmds));
  check('迁移日志记录了拒绝原因', e.snapshot.logs.some((l) => (l.detail ?? '').includes('rejected')));
}

console.log('\n=== 3. 卡死 → 恢复 → 回到播放 ===');
{
  const e = new PlaybackEngine();
  drive(e, { kind: 'start' });
  drive(e, { kind: 'probe-result', result: videoProbe });
  drive(e, { kind: 'prepared', ok: true, rate: 2 });

  // 短暂卡顿(未超阈值)应被忽略
  drive(e, { kind: 'stalled', at: 10, forMs: 3000 });
  check('未达阈值的卡顿被忽略', stateOf(e) === 'PLAYING');

  const cmds = drive(e, { kind: 'stalled', at: 10, forMs: 9000 });
  check('超阈值 → RECOVERING + recover', stateOf(e) === 'RECOVERING' &&
        cmds.some((c) => c.kind === 'recover'));

  const cmds2 = drive(e, { kind: 'recover-done', ok: true });
  check('恢复成功 → PREPARING + prepare(保持原倍速)', stateOf(e) === 'PREPARING' &&
        cmds2.some((c) => c.kind === 'prepare' && c.rate === 2),
        'cmds=' + JSON.stringify(cmds2));
}

console.log('\n=== 4. 恢复连续失败 → 熔断进入 BLOCKED ===');
{
  const e = new PlaybackEngine({ maxRecoveries: 3 });
  drive(e, { kind: 'start' });
  drive(e, { kind: 'probe-result', result: videoProbe });
  drive(e, { kind: 'prepared', ok: true, rate: 2 });
  drive(e, { kind: 'stalled', at: 10, forMs: 9000 });

  drive(e, { kind: 'recover-done', ok: false, reason: 'network' });
  check('第一次恢复失败 → 仍 RECOVERING', stateOf(e) === 'RECOVERING');
  drive(e, { kind: 'recover-done', ok: false, reason: 'network' });
  check('第二次恢复失败 → 仍 RECOVERING', stateOf(e) === 'RECOVERING');
  const cmds = drive(e, { kind: 'recover-done', ok: false, reason: 'network' });
  check('第三次失败 → BLOCKED + notify', stateOf(e) === 'BLOCKED' &&
        cmds.some((c) => c.kind === 'notify'),
        'cmds=' + JSON.stringify(cmds));
  check('通知文案包含失败原因', JSON.stringify(cmds).includes('network'));
}

console.log('\n=== 5. 非视频节点:跳过 → 推进 → 连续跳过熔断 ===');
{
  const e = new PlaybackEngine({ maxSkips: 2 });
  drive(e, { kind: 'start' });

  drive(e, { kind: 'probe-result', result: docProbe });
  let cmds = drive(e, { kind: 'skip-done' });
  check('文档节点 → SKIPPING 后直接 advance', stateOf(e) === 'ADVANCING' &&
        cmds.some((c) => c.kind === 'advance'));
  check('第一次跳过后 skips=1(未达 maxSkips=2)', e.snapshot.skips === 1,
        'skips=' + e.snapshot.skips);

  // 边界语义:skips 在 skip-done 时先自增,再用 >= maxSkips 判定。
  // 因此 maxSkips=2 时,第 2 次跳过就会熔断(不是第 3 次)。
  drive(e, { kind: 'advance-result', outcome: 'advanced', ref: { id: 'doc-2' } });
  drive(e, { kind: 'probe-result', result: docProbe });
  cmds = drive(e, { kind: 'skip-done' });
  check('第 2 次跳过即触发熔断(>= 语义)', stateOf(e) === 'BLOCKED' &&
        cmds.some((c) => c.kind === 'notify'),
        'state=' + stateOf(e) + ' cmds=' + JSON.stringify(cmds));
  check('skips 计数为 2', e.snapshot.skips === 2, 'skips=' + e.snapshot.skips);

  // 熔断后不再响应
  const cmds2 = drive(e, { kind: 'skip-done' });
  check('BLOCKED 后事件被忽略', stateOf(e) === 'BLOCKED' && cmds2.length === 0);
}

console.log('\n=== 6. 跳过计数在遇到视频后清零 ===');
{
  const e = new PlaybackEngine({ maxSkips: 2 });
  drive(e, { kind: 'start' });
  drive(e, { kind: 'probe-result', result: docProbe });
  drive(e, { kind: 'skip-done' });                       // skip #1
  drive(e, { kind: 'advance-result', outcome: 'advanced', ref: { id: 'v-1' } });
  drive(e, { kind: 'probe-result', result: videoProbe }); // 遇到视频 → 清零
  check('遇到视频后 skips 归零', e.snapshot.skips === 0, 'skips=' + e.snapshot.skips);
}

console.log('\n=== 7. 推进被站点锁定 → BLOCKED + 通知 ===');
{
  const e = new PlaybackEngine();
  drive(e, { kind: 'start' });
  drive(e, { kind: 'probe-result', result: videoProbe });
  drive(e, { kind: 'prepared', ok: true, rate: 2 });
  drive(e, { kind: 'ended-signal', at: 861.5, duration: 862 });
  drive(e, { kind: 'verify-result', confirmed: true });
  drive(e, { kind: 'guard-elapsed' });
  const cmds = drive(e, { kind: 'advance-result', outcome: 'blocked', reason: '需先完成测验' });
  check('blocked → BLOCKED', stateOf(e) === 'BLOCKED');
  check('通知文案带原因', cmds.some((c) => c.kind === 'notify' && c.body.includes('测验')),
        'cmds=' + JSON.stringify(cmds));
}

console.log('\n=== 8. 倍速应用失败 → 降级 1x 继续,不阻塞 ===');
{
  const e = new PlaybackEngine();
  drive(e, { kind: 'start' });
  drive(e, { kind: 'probe-result', result: videoProbe });
  const cmds = drive(e, { kind: 'prepared', ok: false, rate: null, reason: 'no-capability' });
  check('prepared 失败 → 仍进入 PLAYING', stateOf(e) === 'PLAYING');
  check('发出 play 命令', cmds.some((c) => c.kind === 'play'));
  check('倍速记录降为 1', e.snapshot.rate === 1, 'rate=' + e.snapshot.rate);
}

console.log('\n=== 9. 外部停止命令 ===');
{
  const e = new PlaybackEngine();
  drive(e, { kind: 'start' });
  drive(e, { kind: 'probe-result', result: videoProbe });
  drive(e, { kind: 'prepared', ok: true, rate: 2 });
  const cmds = drive(e, { kind: 'stop' });
  check('stop → IDLE + stop 命令', stateOf(e) === 'IDLE' &&
        cmds.some((c) => c.kind === 'stop'));
}

console.log('\n=== 10. 迁移日志完整可观测 ===');
{
  const e = new PlaybackEngine();
  drive(e, { kind: 'start' });
  drive(e, { kind: 'probe-result', result: videoProbe });
  drive(e, { kind: 'prepared', ok: true, rate: 2 });
  drive(e, { kind: 'ended-signal', at: 861.5, duration: 862 });
  drive(e, { kind: 'verify-result', confirmed: true });
  const logs = e.snapshot.logs;
  check('记录了 5 次迁移', logs.length === 5, 'logs=' + logs.length);
  check('每次迁移都有 from/to/trigger', logs.every((l) => l.from && l.to && l.trigger));
  check('迁移链正确', logs.map((l) => `${l.from}→${l.to}`).join(',') ===
        'IDLE→RESOLVING,RESOLVING→PREPARING,PREPARING→PLAYING,PLAYING→VERIFYING_END,VERIFYING_END→GUARD_WAIT',
        logs.map((l) => `${l.from}→${l.to}`).join(','));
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

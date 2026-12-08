/* =============================================================================
 * run-all-tests.mjs —— 一条命令跑完全部测试套件
 * -----------------------------------------------------------------------------
 * 为什么需要它:测试分散在 5 个文件里(引擎 2 个 + 适配器 1 个 + 工具链 2 个),
 * 手工逐个跑容易漏,而"漏跑"正是本项目最贵的一类错误。
 *
 * ===== 实现上的关键抉择:不用管道捕获子进程输出 =====
 * 最初用 spawnSync(..., { encoding: 'utf8' }) 直接拿 stdout,结果在受限沙箱下
 * **全部套件都失败**,而且失败原因被误报成"超时" —— 真实原因是 EPERM:
 * 受限模式禁止进程打开命名管道,而管道捕获正是靠管道。
 *
 * 因此这里改为:让子进程把输出**重定向到临时文件**,父进程读文件。
 * 这样既不碰管道,也能拿到完整输出用于解析汇总。
 * 教训与项目其它地方一致:**不要假设失败原因,要把原因打出来**。
 *
 * 用法:
 *   node run-all-tests.mjs            # 跑全部(简洁输出)
 *   node run-all-tests.mjs --verbose  # 打印每个套件完整输出
 * ========================================================================== */

import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const VERBOSE = process.argv.includes('--verbose');

/** 测试清单。顺序刻意从"最底层"到"最外层":
 *  纯逻辑 → 适配器 → 工具链。底层挂了先报,上层结果参考价值有限。 */
const SUITES = [
  {
    name: '倍速控制 SpeedController',
    path: 'packages/core/src/engine/speed-controller.test.ts',
    what: '档位选择、写后校验、按档位降级、漂移复核、回滚容错',
  },
  {
    name: '播放引擎 PlaybackEngine',
    path: 'packages/core/src/engine/playback-engine.test.ts',
    what: '12 状态迁移、结束多信号校验、guard 等待、卡死恢复、跳过热熔断',
  },
  {
    name: '超星适配器 ChaoxingAdapter',
    path: 'packages/adapters/chaoxing/src/adapter.test.ts',
    what: '穿透 4 层 frame、读档位、可见性校验、跨域容错',
  },
  {
    name: '探测脚本 rate-probe',
    path: 'tools/test-rate-probe.mjs',
    what: '探针判定逻辑、可粘贴合法性、确实被执行',
  },
  {
    name: 'content 正则与倍速选择',
    path: 'tools/test-content-regex.mjs',
    what: '真机菜单文本解析、干扰项必须为 null、只从档位集取值',
  },
  {
    name: '跳过已看完节点的判定',
    path: 'tools/test-skip-completed.mjs',
    what: '从 content.js 原文抽取判定函数,测位置判据/站点标记/边界与误判防护',
  },
  {
    name: '非视频判定的三道闸门(v2.3)',
    path: 'tools/test-nonvideo-gate.mjs',
    what: '回放"每节都跳过"事故时间线:观察期 / 播放器 frame / 子树与心跳 / 撤销定时器',
  },
  {
    name: '静音选择(v2.4)',
    path: 'tools/test-mute.mjs',
    what: '原文抽取 applyMute:三态语义、未选择时零写入、写后校验、异常与存储故障容错',
  },
  {
    name: '开关跨 frame 同步(v2.5)',
    path: 'tools/test-switch-sync.mjs',
    what: '存储变化解析、幂等同步、只认开关这一个键;回放"关掉开关其它 frame 还在动手"的事故',
  },
  {
    name: '用户暂停必须被尊重(v2.6)',
    path: 'tools/test-pause-hold.mjs',
    what: '唯一判据 canAutoResume:归因窗口、持久让路、解除口;回放"暂停后视频却走到末尾"',
  },
  {
    name: '后台自动恢复播放(v2.8)',
    path: 'tools/test-hidden-resume.mjs',
    what: '后台被站点暂停后自动重试的节奏:限流、自适应退避、不推翻用户暂停',
  },
  {
    name: '多视频章节联播(v2.11)',
    path: 'tools/test-playlist.mjs',
    what: '同元素换源/新 video/播放器下一集控件;只在确认无后续视频时推进章节',
  },
  {
    name: 'content.js 结构不变量',
    path: 'tools/test-content-structure.mjs',
    what: '关键赋值未丢失、渲染永不抛出、开关默认值、面板 UI、渲染变量声明',
  },
  {
    name: '发布包一致性',
    path: 'tools/test-release.mjs',
    what: '扩展本体与源版本同步、版本号一致、合规红线、校验清单相符',
  },
  {
    name: '发布前防泄漏检查',
    path: 'tools/test-no-secrets.mjs',
    what: '不得含真实课程 id / 课程 URL 参数 / 本机用户目录路径;.gitignore 仍在忽略 release/',
  },
  {
    name: '图标 verify-icons',
    path: 'tools/verify-icons.mjs',
    what: 'PNG 结构 + 逐像素内容(圆角/三角/刻度)',
  },
];

const tmpRoot = mkdtempSync(join(tmpdir(), 'dsh-tests-'));

/** 运行一个套件,返回 { code, signal, error, out }。
 *
 *  输出收集方式:把子进程的 stdout/stderr **直接绑定到已打开的文件描述符**。
 *  这里踩过两个坑,记录在此以免后人重走:
 *    1. spawnSync(..., { encoding:'utf8' }) 用管道捕获 → 受限沙箱下 EPERM
 *       (禁止进程打开命名管道);
 *    2. 换成 `cmd.exe /c "... > 文件"` 的 shell 重定向 → cmd 自身退出码 1,
 *       且输出文件从未被创建(实测确认)。
 *  只有"父进程 openSync 打开文件 + stdio 传 fd"这一种方式在两种环境下都成立。
 */
function runSuite(suite, idx) {
  const outFile = join(tmpRoot, `out-${idx}.txt`);

  let fd;
  try {
    fd = openSync(outFile, 'w');
  } catch (e) {
    return { code: null, signal: null, error: e, out: '' };
  }

  let r;
  try {
    r = spawnSync(process.execPath, [suite.path], {
      stdio: ['ignore', fd, fd],   // 关键:不建管道,输出直接落盘
      timeout: 120000,
    });
  } finally {
    try { closeSync(fd); } catch { /* 忽略 */ }
  }

  let out = '';
  try {
    if (existsSync(outFile)) out = readFileSync(outFile, 'utf8');
  } catch { /* 读取失败时 out 留空,由 error 字段说明 */ }

  return { code: r.status, signal: r.signal, error: r.error, out };
}

const results = [];
let ok = true;

console.log('='.repeat(64));
console.log('跑全部测试套件');
console.log('='.repeat(64));

SUITES.forEach((suite, idx) => {
  console.log(`\n▶ ${suite.name}`);
  console.log(`  ${suite.what}`);

  if (!existsSync(suite.path)) {
    console.log(`  ✗ 失败:文件不存在 ${suite.path}`);
    results.push({ ...suite, status: 'missing', passed: 0, failed: 0, why: '文件不存在' });
    ok = false;
    return;
  }

  const r = runSuite(suite, idx);
  const out = r.out || '';
  const summary = out.match(/通过\s*(\d+)\s*项,失败\s*(\d+)\s*项/);
  const passed = summary ? Number(summary[1]) : 0;
  const failed = summary ? Number(summary[2]) : 0;

  // 失败原因必须说清楚,不能一句"失败"了事
  let status = 'pass';
  let why = '';
  if (r.error) {
    status = 'error';
    why = `启动子进程失败:${r.error.code || r.error.message}`;
  } else if (r.signal) {
    status = 'error';
    why = `被信号终止:${r.signal}`;
  } else if (r.code === null) {
    status = 'error';
    why = '超时(超过 120 秒未结束)';
  } else if (r.code !== 0) {
    status = 'fail';
    why = `退出码 ${r.code}`;
  }

  if (status !== 'pass') ok = false;

  if (VERBOSE || status !== 'pass') {
    console.log('  ── 输出 ──');
    const lines = out.split('\n');
    lines.slice(0, 60).forEach((l) => { if (l.trim()) console.log('  ' + l); });
    if (lines.length > 60) console.log(`  ...(省略 ${lines.length - 60} 行,用 --verbose 查看)`);
    if (!out.trim()) console.log('  (子进程没有任何输出)');
    console.log('  ── 输出结束 ──');
  }

  const mark = status === 'pass' ? '✓ 通过' : (status === 'fail' ? '✗ 失败' : '⚠ 执行异常');
  console.log(`  ${mark}  断言 通过 ${passed} / 失败 ${failed}` + (why ? `  (${why})` : ''));

  if (status !== 'pass') {
    const detail = out.split('\n')
      .filter((l) => l.includes('FAIL') || l.trim().startsWith('- ') || l.includes('Error'));
    if (detail.length) {
      console.log('  失败明细:');
      detail.slice(0, 10).forEach((l) => console.log('    ' + l.trim()));
      if (detail.length > 10) console.log(`    ...另有 ${detail.length - 10} 条`);
    }
  }

  results.push({ ...suite, status, passed, failed, why });
});

/* ---------- 汇总 ---------- */
const totalPassed = results.reduce((a, r) => a + r.passed, 0);
const totalFailed = results.reduce((a, r) => a + r.failed, 0);
const bad = results.filter((r) => r.status !== 'pass');

console.log('\n' + '='.repeat(64));
console.log('汇总');
console.log('='.repeat(64));
for (const r of results) {
  const mark = r.status === 'pass' ? '✓' : (r.status === 'fail' ? '✗' : '⚠');
  console.log(`  ${mark} ${r.name.padEnd(30, ' ')} 通过 ${String(r.passed).padStart(3)}  失败 ${r.failed}` +
    (r.why ? `  ${r.why}` : ''));
}
console.log('-'.repeat(64));
console.log(`  套件: ${results.length - bad.length}/${results.length} 通过`);
console.log(`  断言: ${totalPassed} 通过, ${totalFailed} 失败`);
console.log('='.repeat(64));
console.log(ok ? '\n全部测试通过' : '\n存在失败项,请查看上方明细');

try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* 忽略清理失败 */ }

process.exit(ok ? 0 : 1);

/* tools/test-release.mjs
 * -----------------------------------------------------------------------------
 * 发布包一致性测试。
 *
 * 为什么需要:发布包是**手工复制**出来的,最容易出的问题是
 * "改了源版本却忘了同步到发布包" —— 结果发出去的还是旧的、甚至有 bug 的版本。
 * 这类错误在开发机上完全看不出来,只有接收方会撞上。
 *
 * 检查三件事:
 *   1. 发布包存在且完整(所有必需文件都在);
 *   2. 扩展本体与源版本一致(唯一允许的差异:面板文案,且必须写明);
 *   3. 版本号在 manifest 与 content.js 之间一致,且与发布包目录名一致。
 *
 * 运行: node tools/test-release.mjs
 */

import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

const SRC_EXT = 'apps/extension';
const REL_DIR = 'release';
const SRC_MANIFEST = 'apps/extension/manifest.json';

let pass = 0;
const fails = [];
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fails.push(name + (detail ? '  → ' + detail : '')); console.log('  FAIL  ' + name + (detail ? '  → ' + detail : '')); }
};

const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');

console.log('\n=== 1. 发布包是否存在 ===');
if (!existsSync(REL_DIR)) {
  console.log('  SKIP  尚未创建发布包(release/ 不存在)—— 这不影响开发');
  console.log('\n' + '='.repeat(50));
  console.log('通过 ' + pass + ' 项,失败 0 项');
  process.exit(0);
}

/* 版本化发布包:release\dsh-autoplay-vX.Y\
 * 排除 release\current —— 那是"浏览器加载用的固定路径",不是发布包:
 * 它只有 extension 子目录、没有文档与校验清单,目录名也不含版本号。 */
const pkgs = readdirSync(REL_DIR).filter((n) => {
  const p = join(REL_DIR, n);
  if (!statSync(p).isDirectory()) return false;
  if (n === 'current') return false;                     // 固定加载路径,另有专门检查
  if (!/^dsh-autoplay-v[\d.]+$/.test(n)) return false;    // 只认版本化目录
  return existsSync(join(p, 'extension', 'manifest.json'));
});

check('找到至少一个发布包目录', pkgs.length > 0, 'release/ 下没有含 extension/ 的目录');
if (!pkgs.length) { console.log(''); process.exit(1); }

for (const pkg of pkgs) {
  const root = join(REL_DIR, pkg);
  const ext = join(root, 'extension');
  console.log(`\n=== 检查发布包 ${pkg} ===`);

  /* ---- 2. 必需文件 ---- */
  const required = [
    'extension/manifest.json', 'extension/content.js', 'extension/background.js',
    'extension/popup.html', 'extension/icons/icon16.png',
    'extension/icons/icon48.png', 'extension/icons/icon128.png',
    'README.md', '安装说明.md', '使用说明.md', '免责声明与使用须知.md', '校验信息.txt',
  ];
  const missing = required.filter((f) => !existsSync(join(root, f)));
  check('必需文件齐全', missing.length === 0, '缺失: ' + missing.join(', '));

  /* ---- 3. 扩展本体与源版本一致 ---- */
  const sameFiles = ['manifest.json', 'background.js', 'popup.html'];
  for (const f of sameFiles) {
    const a = join(SRC_EXT, f);
    const b = join(ext, f);
    if (!existsSync(b)) { check(f + ' 存在', false, '发布包里缺失'); continue; }
    check(f + ' 与源版本一致', sha(a) === sha(b), '内容不同步 —— 改了源版本但没更新发布包?');
  }
  for (const f of ['icon16.png', 'icon48.png', 'icon128.png']) {
    const a = join(SRC_EXT, 'icons', f);
    const b = join(ext, 'icons', f);
    if (!existsSync(b)) { check(f + ' 存在', false, ''); continue; }
    check(f + ' 与源版本一致', sha(a) === sha(b));
  }

  /* content.js 允许"面板文案"这一处刻意差异(详细区的折叠提示语)。
   * v2.3 起把这句文案直接写进了**源版本**,发布包不再手工改字 ——
   * 手工改发布包正是"改了源忘了改发布包"这类事故的温床。 */
  const srcC = readFileSync(join(SRC_EXT, 'content.js'), 'utf8');
  const relC = readFileSync(join(ext, 'content.js'), 'utf8');
  check('content.js 已随源版本更新(长度差在合理范围)',
        Math.abs(relC.length - srcC.length) < 500,
        `源 ${srcC.length} / 发布 ${relC.length} —— 差异过大,可能忘记同步`);
  check('发布版的面板文案是友好文案(而非旧版残留)',
        relC.includes('连接状态、档位、判定依据'),
        '未找到发布版专属文案 —— 可能复制了未优化版本');

  /* ---- 4. 版本号一致 ---- */
  const mRel = JSON.parse(readFileSync(join(ext, 'manifest.json'), 'utf8'));
  const mSrc = JSON.parse(readFileSync(SRC_MANIFEST, 'utf8'));
  check('manifest 版本号与源版本一致', mRel.version === mSrc.version,
        `发布 ${mRel.version} / 源 ${mSrc.version}`);

  const verInCode = /EXT_VERSION\s*=\s*'v([\d.]+)'/.exec(relC);
  check('content.js 里有版本号常量', !!verInCode);
  if (verInCode) {
    // manifest 用三段式 1.1.0,代码里用 v1.1 —— 前两段必须一致
    const short = mRel.version.split('.').slice(0, 2).join('.');
    check('版本号在 manifest 与代码间一致',
          verInCode[1] === short,
          `代码 v${verInCode[1]} / manifest ${mRel.version}`);
    // 目录名也要能对上,否则用户分不清手里的版本
    check('发布包目录名含版本号', pkg.includes(short),
          `目录 ${pkg} vs 版本 ${short}`);
  }

  /* ---- 5. 合规红线在发布版里仍然成立 ---- */
  check('发布版 content.js 无网络请求',
        !/fetch\s*\(|XMLHttpRequest|sendBeacon/.test(relC),
        '出现网络请求代码 —— 触碰合规红线');
  const relB = readFileSync(join(ext, 'background.js'), 'utf8');
  check('发布版 background.js 无网络请求',
        !/fetch\s*\(|XMLHttpRequest|sendBeacon/.test(relB));
  check('发布版默认开关为关闭',
        relC.includes('S.enabled = v[STORAGE_KEY_ENABLED] === true;'));
  check('发布版不含"去学习"点击逻辑',
        !/querySelectorAll\('\.nextChapter, \.preChapter, \.popMoveDele'\)/.test(relC),
        '兜底选择器含 popMoveDele → 会误点"去学习"');
  /* console.log 只允许出现在 __dshDump / __dshDiag 这两个"用户主动取日志"
   * 的诊断函数里 —— 那是它们的功能本身,不是调试残留。 */
  const relLogCalls = (relC.match(/console\.log\(/g) || []).length;
  check('发布版无多余的 console.log 调试残留', relLogCalls <= 2,
        `出现 ${relLogCalls} 处(允许 2 处:__dshDump 与 __dshDiag)`);

  /* ---- 6. 校验清单覆盖所有文件 ---- */
  const sumPath = join(root, '校验信息.txt');
  if (existsSync(sumPath)) {
    const sumText = readFileSync(sumPath, 'utf8');
    const listed = new Set();
    for (const line of sumText.split(/\r?\n/)) {
      const m = /^([0-9a-f]{64})\s{2}(.+)$/.exec(line.trim());
      if (m) listed.add(m[2].trim());
    }
    const actual = [];
    const walk = (dir, base = '') => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        const rel = base ? base + '\\' + name : name;
        if (statSync(full).isDirectory()) walk(full, rel);
        else if (name !== '校验信息.txt') actual.push(rel);
      }
    };
    walk(root);
    const unlisted = actual.filter((f) => !listed.has(f));
    check('校验清单覆盖所有文件', unlisted.length === 0,
          '未列入校验: ' + unlisted.join(', '));

    // 逐项验证哈希是否与当前文件相符(防止改了文件忘了更新清单)
    let mismatch = [];
    for (const [rel, want] of Array.from(listed).map((r) => {
      const m = new RegExp('^([0-9a-f]{64})\\s{2}' + r.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'm').exec(sumText);
      return m ? [r, m[1]] : [r, null];
    })) {
      const full = join(root, rel);
      if (!existsSync(full)) { mismatch.push(rel + '(缺失)'); continue; }
      if (want && sha(full) !== want) mismatch.push(rel + '(哈希不符)');
    }
    check('校验清单的哈希与当前文件相符', mismatch.length === 0,
          mismatch.join(', '));
  }
}

/* ==================== 固定加载路径的特殊检查 ====================
 * release\current\extension 是"浏览器加载用的路径",它必须是**最新的**,
 * 否则用户加载到的就是旧代码 —— 而且它不会因为缺文档而报错,更难发现。 */
console.log('\n=== 检查固定加载路径 release/current ===');
{
  const cur = join(REL_DIR, 'current', 'extension');
  if (!existsSync(join(cur, 'manifest.json'))) {
    console.log('  SKIP  尚未创建 release/current(运行 tools/sync-current.ps1 可生成)');
  } else {
    for (const f of ['manifest.json', 'content.js', 'background.js', 'popup.html',
                     'icons/icon16.png', 'icons/icon48.png', 'icons/icon128.png']) {
      const a = join(SRC_EXT, f);
      const b = join(cur, f);
      if (!existsSync(b)) { check('current/' + f + ' 存在', false, '缺失'); continue; }
      check('current/' + f + ' 与源版本一致', sha(a) === sha(b),
            '固定路径是旧版本 → 用户加载到旧代码!');
    }
    const mCur = JSON.parse(readFileSync(join(cur, 'manifest.json'), 'utf8'));
    const mSrc = JSON.parse(readFileSync(SRC_MANIFEST, 'utf8'));
    check('current 版本号与源版本一致', mCur.version === mSrc.version,
          `current ${mCur.version} / 源 ${mSrc.version}`);
  }
}

console.log('\n' + '='.repeat(56));
console.log('通过 ' + pass + ' 项,失败 ' + fails.length + ' 项');
if (fails.length) { console.log('\n失败明细:'); fails.forEach((f) => console.log('  - ' + f)); }
console.log('='.repeat(56));
process.exit(fails.length ? 1 : 0);

/* tools/test-no-secrets.mjs
 * -----------------------------------------------------------------------------
 * 发布前防泄漏检查:**真实课程信息一律不得进入仓库**。
 *
 * 由来:准备开源时发现,真机探测留下的"实测证据"里含着**真实课程的对象 id**
 * 与**课程名**(写在注释、探测脚本和测试用例里,一共 3 个文件)。
 * 这些东西本身不算密码,但它们能指向具体学校/班级/课程 ——
 * 对一个要公开的仓库来说属于不该外泄的个人信息。
 *
 * 更要紧的是:**Git 的提交历史是永久的**。一旦 push 出去,后面再删也删不干净
 * (需要 rewrite history + 强推,还要假定没人 fork 过)。
 * 所以这件事必须在**第一次提交之前**拦住,并且要能**每次都拦住**。
 *
 * 因此本文件把"不许出现真实课程 id"变成一条可执行的规则:
 *   - 扫描工作区所有文本文件(排除 .git / node_modules / release/ 等);
 *   - 命中任何"像超星对象 id 的长数字"就失败,并给出改法;
 *   - 顺带检查 .gitignore 是否仍在忽略 release/。
 *
 * 规则是**模式匹配,不写任何真实值** —— 否则检查文件自己就成了泄漏源。
 * 测试用例里请一律使用 9001xxxxxx 这类一眼假的编号。
 */

import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, extname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

/* 必须用 fileURLToPath 而不是 URL.pathname:
 * 后者是**百分号编码**的路径(中文用户名会变成 %E4%BB%A3),
 * 拿去做 readdirSync 会一个文件都扫不到 —— 而且是**静默**扫不到。
 * 第一次写这个检查时就踩了,靠"扫描确实执行了(文件数 > 10)"那条断言才发现。 */
const ROOT = fileURLToPath(new URL('..', import.meta.url));

let pass = 0;
const fails = [];
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fails.push(name + (detail ? '  → ' + detail : '')); console.log('  FAIL  ' + name + '  → ' + detail); }
};

/* ---------- 扫描范围 ----------
 * 排除项都是"没有意义的生成物/第三方内容",以及 release/(由源码派生,
 * 且已 gitignore;它是否干净由 test-release.mjs 间接保证)。 */
const SKIP_DIRS = new Set(['.git', 'node_modules', '.dsh-verify', 'release', 'dist', 'build']);
const TEXT_EXT = new Set(['.js', '.mjs', '.cjs', '.ts', '.jsx', '.tsx', '.json',
                          '.md', '.html', '.css', '.ps1', '.txt', '.yml', '.yaml', '']);

function walk(dir, out = []) {
  let names = [];
  try { names = readdirSync(dir); } catch { return out; }
  for (const name of names) {
    const full = join(dir, name);
    let st;
    try { st = statSync(full); } catch { continue; }
    if (st.isDirectory()) {
      if (SKIP_DIRS.has(name)) continue;
      walk(full, out);
    } else if (TEXT_EXT.has(extname(name).toLowerCase())) {
      out.push(full);
    }
  }
  return out;
}

/* ---------- 规则 ----------
 * 每条规则 = { name, re, why, how }
 * 全部只描述"形状",不含任何真实值。 */
const RULES = [
  {
    name: '真实对象 id 形状的长数字(12xxxxxxxx)',
    // 超星的对象 id 实测形如 1216xxxxxx(10 位、以 12 开头)。
    // 这条同时挡住 chapterId / knowledgeid / objectid / clazzid 的取值。
    re: /\b12\d{8}\b/g,
    why: '看起来是真实课程的对象 id —— 会指向具体课程,不该公开',
    how: '测试/示例里请改用 9001xxxxxx 这类一眼假的编号;注释里写 <objectId> 占位符',
  },
  {
    name: 'URL 参数里的长数字 id',
    re: /[?&](chapterId|knowledgeid|objectid|clazzid|courseId|coursId)=(\d{6,})/g,
    why: '真实课程 URL 的参数值被粘进了代码或文档',
    how: '把它换成 <占位符>;需要举例时用 ?chapterId=<objectId>',
  },
  {
    name: '本机用户目录路径(含用户名)',
    re: /[A-Za-z]:\\+Users\\+[^\\/\s"']+/g,
    why: '暴露本机用户名 / 目录结构',
    how: '文档里写通用路径(例如 D:\\dsh-autoplay\\),不要写你自己的用户目录',
  },
];

console.log('\n=== 1. 扫描工作区:真实课程信息与个人路径 ===');
const files = walk(ROOT);
console.log(`  (扫描 ${files.length} 个文本文件,已排除 ${[...SKIP_DIRS].join(' / ')})`);

const hits = [];
for (const file of files) {
  let text = '';
  try { text = readFileSync(file, 'utf8'); } catch { continue; }
  const lines = text.split(/\r?\n/);
  for (const rule of RULES) {
    rule.re.lastIndex = 0;
    for (let i = 0; i < lines.length; i++) {
      rule.re.lastIndex = 0;
      const m = rule.re.exec(lines[i]);
      if (m) {
        hits.push({
          file: relative(ROOT, file).replace(/\\/g, '/'),
          line: i + 1,
          rule: rule.name,
          sample: m[0].slice(0, 40),
          why: rule.why,
          how: rule.how,
        });
      }
    }
  }
}

for (const rule of RULES) {
  const same = hits.filter((h) => h.rule === rule.name);
  check(`未发现:${rule.name}`, same.length === 0,
        same.length ? `${same.length} 处 —— ${same[0].file}:${same[0].line} (${same[0].sample})。${same[0].how}` : '');
}

console.log('\n=== 2. .gitignore 必须继续忽略不该提交的东西 ===');
{
  const gi = existsSync(join(ROOT, '.gitignore')) ? readFileSync(join(ROOT, '.gitignore'), 'utf8') : '';
  check('.gitignore 存在', !!gi, '没有 .gitignore → 可能把构建产物/发布包提交进去');
  check('忽略 release/(发布包含扩展成品)', /^\s*release\/\s*$/m.test(gi),
        'release/ 不再被忽略 → 发布包(内含课程相关的实测记录)会被提交');
  check('忽略 node_modules/', /^\s*node_modules\/\s*$/m.test(gi));
}

console.log('\n=== 3. 报告(便于人工复核) ===');
{
  if (hits.length) {
    console.log('  需要修改的位置:');
    for (const h of hits.slice(0, 20)) {
      console.log(`    ${h.file}:${h.line}  [${h.rule}]  ${h.sample}`);
      console.log(`      → ${h.how}`);
    }
    if (hits.length > 20) console.log(`    ...另有 ${hits.length - 20} 处`);
  } else {
    console.log('  干净:没有发现真实 id、真实课程 URL 参数或本机用户目录路径。');
  }
  /* 这条断言永远为真,只是为了让"扫描确实跑了"这件事在输出里可见 ——
   * 与 test-rate-probe 里"确认探针确实被执行"同一个思路:
   * 一个静默什么都没扫的检查,和没有检查是一样的。 */
  check('扫描确实执行了(文件数 > 10)', files.length > 10, `实际扫描 ${files.length} 个文件`);
}

console.log('\n' + '='.repeat(56));
console.log('通过 ' + pass + ' 项,失败 ' + fails.length + ' 项');
if (fails.length) { console.log('\n失败明细:'); fails.forEach((f) => console.log('  - ' + f)); }
console.log('='.repeat(56));
process.exit(fails.length ? 1 : 0);

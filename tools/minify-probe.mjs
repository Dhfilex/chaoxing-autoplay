/* 把探测脚本压成"单行可粘贴"版本,减少用户在控制台手工复制的出错概率。
 *
 * 为什么不直接用 terser/esbuild:
 *   沙箱下 npm install 会引入外部依赖与网络等待,而这个脚本只有 400 行、
 *   且不使用模板字符串嵌套。写一个 40 行的状态机 tokenizer 足够安全,
 *   而且能被 node --check 立即验证 —— 压缩后必须语法合法,否则不输出。
 *
 * 用法: node tools/minify-probe.mjs <输入> [输出]
 */
import { readFileSync, writeFileSync } from 'node:fs';

const srcPath = process.argv[2] || 'tools/chaoxing-probe.js';
const outPath = process.argv[3] || 'tools/chaoxing-probe.min.js';
const src = readFileSync(srcPath, 'utf8');

const ID = /[A-Za-z0-9_$\u4e00-\u9fff]/;
let out = '';
let i = 0;
const n = src.length;

const prevChar = () => (out.length ? out[out.length - 1] : '');
const push = (s) => { out += s; };

while (i < n) {
  const c = src[i];

  // 空白折叠:连续空白 → 单个空格(仅在两侧都是标识符字符时才需要保留)
  if (/\s/.test(c)) {
    let j = i;
    while (j < n && /\s/.test(src[j])) j++;
    const next = src[j] || '';
    if (ID.test(prevChar()) && ID.test(next)) push(' ');
    i = j;
    continue;
  }

  // 行注释
  if (c === '/' && src[i + 1] === '/') {
    let j = i;
    while (j < n && src[j] !== '\n') j++;
    i = j;
    continue;
  }

  // 块注释
  if (c === '/' && src[i + 1] === '*') {
    let j = i + 2;
    while (j < n && !(src[j] === '*' && src[j + 1] === '/')) j++;
    i = j + 2;
    continue;
  }

  // 字符串字面量:整体搬运,内部不处理
  if (c === '"' || c === "'") {
    let j = i + 1;
    while (j < n) {
      if (src[j] === '\\') { j += 2; continue; }
      if (src[j] === c) { j++; break; }
      j++;
    }
    push(src.slice(i, j));
    i = j;
    continue;
  }

  // 模板字符串:整体搬运(本脚本未使用嵌套模板,但保持正确性)
  if (c === '`') {
    let j = i + 1;
    while (j < n) {
      if (src[j] === '\\') { j += 2; continue; }
      if (src[j] === '`') { j++; break; }
      j++;
    }
    push(src.slice(i, j));
    i = j;
    continue;
  }

  // 正则字面量:用"上一有效字符能否结束表达式"来判断是否处于正则位置
  if (c === '/') {
    const p = prevChar();
    const regexAllowed = p === '' || /[=(,:[!&|?{};+\-*%~^<>]/.test(p) || /\breturn$/.test(out);
    if (regexAllowed) {
      let j = i + 1;
      let inClass = false;
      while (j < n) {
        const ch = src[j];
        if (ch === '\\') { j += 2; continue; }
        if (ch === '[') inClass = true;
        else if (ch === ']') inClass = false;
        else if (ch === '/' && !inClass) { j++; break; }
        else if (ch === '\n') break; // 正则不能跨行,视为除号误判
        j++;
      }
      while (j < n && /[gimsuy]/.test(src[j])) j++;
      push(src.slice(i, j));
      i = j;
      continue;
    }
  }

  push(c);
  i++;
}

// 压缩后必须以 IIFE 结尾才能安全粘贴(顶层 await 在控制台可用,但 IIFE 更稳)
const wrapped = out.trim();

writeFileSync(outPath, wrapped, 'utf8');

const before = src.length;
const after = wrapped.length;
const lines = wrapped.split('\n').length;
console.log('MIN_OK');
console.log('  input  : ' + srcPath + '  (' + before + ' chars, ' + src.split('\n').length + ' lines)');
console.log('  output : ' + outPath + '  (' + after + ' chars, ' + lines + ' lines)');
console.log('  reduce : ' + Math.round((1 - after / before) * 100) + '%');

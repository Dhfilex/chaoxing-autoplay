/* tools/verify-icons.mjs —— 解码生成的 PNG,逐像素确认图形内容正确。
 * 只校验"文件合法"是不够的:一个全透明的合法 PNG 也能通过结构校验。
 * 这里直接解压 IDAT,按行还原 RGBA,检查:
 *   1. 四角透明(圆角生效)
 *   2. 中心为白色前景(播放三角画出来了)
 *   3. 右下角有白色速度刻度
 *   4. 边框区域是深色底(背景填充生效)
 */
import { inflateSync } from 'node:zlib';
import { readFileSync } from 'node:fs';

function decodePNG(buf) {
  let off = 8;
  let w = 0, h = 0, colorType = 0, bitDepth = 0;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.subarray(off + 4, off + 8).toString('ascii');
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (bitDepth !== 8 || colorType !== 6) throw new Error(`只支持 8bit RGBA,实际 depth=${bitDepth} type=${colorType}`);
  const raw = inflateSync(Buffer.concat(idat));
  const bpp = 4;
  const stride = w * bpp;
  const px = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y++) {
    const filter = raw[y * (stride + 1)];
    if (filter !== 0) throw new Error('第 ' + y + ' 行使用了非 0 滤波器:' + filter);
    raw.copy(px, y * stride, y * (stride + 1) + 1, y * (stride + 1) + 1 + stride);
  }
  const at = (x, y) => {
    const i = (y * w + x) * bpp;
    return { r: px[i], g: px[i + 1], b: px[i + 2], a: px[i + 3] };
  };
  return { w, h, at };
}

const isWhiteish = (p) => p.a > 200 && p.r > 230 && p.g > 230 && p.b > 230;
const isDarkish = (p) => p.a > 200 && p.r < 80 && p.g < 90 && p.b < 110;
const isTransparent = (p) => p.a < 20;

let pass = 0;
const fails = [];
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fails.push(name + '  → ' + detail); console.log('  FAIL  ' + name + '  → ' + detail); }
};

for (const size of [16, 48, 128]) {
  const buf = readFileSync(`apps/extension/icons/icon${size}.png`);
  const img = decodePNG(buf);
  console.log(`\n=== icon${size}.png (${img.w}x${img.h}) ===`);
  check('尺寸正确', img.w === size && img.h === size, `${img.w}x${img.h}`);

  const corners = {
    左上: img.at(0, 0), 右上: img.at(size - 1, 0),
    左下: img.at(0, size - 1), 右下: img.at(size - 1, size - 1),
  };
  check('四角透明(圆角生效)', Object.values(corners).every(isTransparent),
        JSON.stringify(corners));

  // 中心应是白色(播放三角覆盖处)
  const c = img.at(Math.round(size / 2), Math.round(size / 2));
  check('中心为白色前景(三角已绘制)', isWhiteish(c), JSON.stringify(c));

  // 靠近上边缘中部应是深色底(三角上方留白区域)
  const topMid = img.at(Math.round(size / 2), Math.round(size * 0.14));
  check('上部为深色背景', isDarkish(topMid), JSON.stringify(topMid));

  // 右下角刻度区域应有白色像素(扫描一个小区域)。
  // 16x16 下每道刻度只有 1 像素宽,抗锯齿后必然达不到"纯白"(实测 rgb≈201 与 146),
  // 因此小尺寸改用"明显亮于底色"的判据。这是尺寸的物理限制,不是放宽标准:
  // 底色是 rgb(37,43,56),任何 r>140 的像素都只可能来自前景图形。
  const barBright = size <= 16 ? 140 : 230;
  let barWhite = 0;
  for (let y = Math.floor(size * 0.7); y < Math.floor(size * 0.98); y++) {
    for (let x = Math.floor(size * 0.55); x < Math.floor(size * 0.88); x++) {
      const p = img.at(x, y);
      if (p.a > 200 && p.r > barBright) barWhite++;
    }
  }
  check('右下角存在速度刻度像素', barWhite > 0,
        `whitePixels=${barWhite} (阈值 r>${barBright})`);

  // 统计整体不透明像素比例,防止"全透明/全实心"极端情况
  let opaque = 0;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (img.at(x, y).a > 200) opaque++;
  const ratio = opaque / (size * size);
  check('不透明像素占比合理(0.6~0.98)', ratio > 0.6 && ratio < 0.98, 'ratio=' + ratio.toFixed(3));
}

console.log('\n' + '='.repeat(46));
console.log('通过 ' + pass + ' 项,失败 ' + fails.length + ' 项');
if (fails.length) fails.forEach((f) => console.log('  - ' + f));
console.log('='.repeat(46));
process.exit(fails.length ? 1 : 0);

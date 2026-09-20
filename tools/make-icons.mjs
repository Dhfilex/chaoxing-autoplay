/* =============================================================================
 * tools/make-icons.mjs —— 生成扩展图标 PNG
 * -----------------------------------------------------------------------------
 * 为什么手写 PNG 编码而不是装 sharp/canvas:
 *   本机沙箱下 npm install 有网络依赖风险,而我们要的只是三个纯色+三角形的
 *   小图。PNG 的最小实现(签名 + IHDR + IDAT + IEND)大约 60 行,
 *   zlib 是 Node 内置的,零依赖、可复现、可验证。
 *
 * 设计:深色圆角方块 + 白色播放三角 + 右下角速度刻度(表达"倍速播放")。
 * 用法: node tools/make-icons.mjs
 * ========================================================================== */

import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';

/* ---------- CRC32(PNG 每个 chunk 都要带) ---------- */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/* ---------- PNG chunk ---------- */
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/* ---------- 绘制 ---------- */
/**
 * 用 4x 超采样绘制后降采样,得到抗锯齿边缘。
 * 直接在目标分辨率画会有明显锯齿,而图标虽小却最容易被看出粗糙。
 */
function drawRGBA(size) {
  const SS = 4;                       // 超采样倍数
  const W = size * SS;
  const acc = new Float64Array(size * size * 4);

  const radius = W * 0.22;            // 圆角半径
  const inRoundRect = (x, y) => {
    const rx = Math.min(x, W - 1 - x);
    const ry = Math.min(y, W - 1 - y);
    if (rx >= radius || ry >= radius) return true;
    const dx = radius - rx;
    const dy = radius - ry;
    return dx * dx + dy * dy <= radius * radius;
  };

  // 播放三角:重心略偏右,视觉更平衡
  const tri = {
    x0: W * 0.34, x1: W * 0.74,
    y0: W * 0.28, y1: W * 0.72,
  };
  const inTriangle = (x, y) => {
    if (y < tri.y0 || y > tri.y1) return false;
    const t = (y - tri.y0) / (tri.y1 - tri.y0);       // 0 上 → 1 下
    const half = (tri.x1 - tri.x0) / 2;
    const cx = tri.x0 + half;
    const left = cx - half * (1 - Math.abs(t * 2 - 1));
    const right = cx + half * (1 - Math.abs(t * 2 - 1));
    return x >= left && x <= right;
  };

  // 右下角速度刻度:两道横杠,表达"加速"
  const bars = [
    { x0: 0.62, x1: 0.80, y0: 0.78, y1: 0.83 },
    { x0: 0.62, x1: 0.68, y0: 0.88, y1: 0.93 },
  ];
  const inBar = (x, y) => bars.some((b) =>
    x >= W * b.x0 && x <= W * b.x1 && y >= W * b.y0 && y <= W * b.y1);

  const BG = [0x25, 0x2b, 0x38];      // 深蓝灰底
  const FG = [0xff, 0xff, 0xff];      // 白色前景

  for (let sy = 0; sy < W; sy++) {
    for (let sx = 0; sx < W; sx++) {
      const tx = Math.floor(sx / SS);
      const ty = Math.floor(sy / SS);
      const idx = (ty * size + tx) * 4;

      if (!inRoundRect(sx, sy)) continue;              // 圆角外:透明

      const isGlyph = inTriangle(sx, sy) || inBar(sx, sy);
      const [r, g, b] = isGlyph ? FG : BG;
      acc[idx] += r;
      acc[idx + 1] += g;
      acc[idx + 2] += b;
      acc[idx + 3] += 255;
    }
  }

  const samples = SS * SS;
  const out = Buffer.alloc(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    const a = acc[i * 4 + 3] / 255;                    // 覆盖的采样数
    if (a === 0) continue;                             // 全透明
    const cover = acc[i * 4 + 3] / (255 * samples);    // 覆盖率(用于抗锯齿)
    // 颜色按覆盖的采样平均,alpha 用覆盖率 —— 这样边缘是半透明而不是硬切
    out[i * 4] = Math.round(acc[i * 4] / Math.max(1, acc[i * 4 + 3] / 255));
    out[i * 4 + 1] = Math.round(acc[i * 4 + 1] / Math.max(1, acc[i * 4 + 3] / 255));
    out[i * 4 + 2] = Math.round(acc[i * 4 + 2] / Math.max(1, acc[i * 4 + 3] / 255));
    out[i * 4 + 3] = Math.round(cover * 255);
  }
  return out;
}

/* ---------- 组装 PNG ---------- */
function makePNG(size) {
  const rgba = drawRGBA(size);

  // 每行前加一个 filter 字节(0 = None)
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);      // width
  ihdr.writeUInt32BE(size, 4);      // height
  ihdr[8] = 8;                      // bit depth
  ihdr[9] = 6;                      // color type 6 = RGBA
  ihdr[10] = 0;                     // compression
  ihdr[11] = 0;                     // filter
  ihdr[12] = 0;                     // interlace

  return Buffer.concat([
    PNG_SIG,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ---------- 输出 + 自校验 ---------- */
/** 独立的 PNG 结构校验:重新解析刚生成的文件,确认头部、尺寸、CRC 都正确。 */
function verifyPNG(buf, expectSize) {
  const problems = [];
  if (!buf.subarray(0, 8).equals(PNG_SIG)) problems.push('签名错误');

  // 解析 IHDR
  const ihdrType = buf.subarray(12, 16).toString('ascii');
  if (ihdrType !== 'IHDR') problems.push('第一个 chunk 不是 IHDR,实际=' + ihdrType);
  const w = buf.readUInt32BE(16);
  const h = buf.readUInt32BE(20);
  if (w !== expectSize || h !== expectSize) problems.push(`尺寸不符 ${w}x${h}`);

  // 遍历所有 chunk 校验 CRC
  let off = 8;
  let chunks = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.subarray(off + 4, off + 8).toString('ascii');
    const data = buf.subarray(off + 8, off + 8 + len);
    const stored = buf.readUInt32BE(off + 8 + len);
    const actual = crc32(buf.subarray(off + 4, off + 8 + len));
    if (stored !== actual) problems.push(`chunk ${type} 的 CRC 不匹配`);
    chunks.push(type);
    off += 12 + len;
  }
  if (chunks[0] !== 'IHDR') problems.push('chunk 顺序错误');
  if (chunks[chunks.length - 1] !== 'IEND') problems.push('缺少 IEND 结尾');
  if (!chunks.includes('IDAT')) problems.push('缺少 IDAT');

  return { ok: problems.length === 0, problems, chunks, w, h };
}

/* ---------- 主流程 ---------- */
mkdirSync('apps/extension/icons', { recursive: true });

let allOk = true;
for (const size of [16, 48, 128]) {
  const png = makePNG(size);
  const path = `apps/extension/icons/icon${size}.png`;
  writeFileSync(path, png);

  const v = verifyPNG(png, size);
  allOk = allOk && v.ok;
  console.log(
    (v.ok ? '  OK    ' : '  FAIL  ') + path +
    `  ${png.length} 字节  ${v.w}x${v.h}` +
    `  chunks=[${v.chunks.join(',')}]` +
    (v.ok ? '' : '  问题: ' + v.problems.join('; '))
  );
}

console.log(allOk ? '\n全部图标生成并通过结构校验' : '\n有图标校验失败');
process.exit(allOk ? 0 : 1);

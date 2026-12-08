// 极简 QR 码编码器（纯 JS，无第三方依赖）。
//
// 用途：把局域网访问地址画成二维码，手机扫一下就能打开，
// 不必再手抄 192.168.x.x，也不用担心书签里的旧地址失效。
//
// 支持范围：字节模式、纠错等级 M、版本 1–10（最多约 200 字节，足够放一个 URL）。
// 参考 ISO/IEC 18004 的公开流程实现：分段 → 纠错 → 布点 → 掩码 → 格式信息。
//
// 正确性由 tests/qrcode.test.mjs 用 Chrome 的 BarcodeDetector 独立解码验证。

// ---- GF(256) 运算 ----
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
}
const gfMul = (a, b) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);

// ---- 版本 / 纠错表（纠错等级 M）----
// blocks: [[块数, 每块数据字节], ...]；ec: 每块纠错字节数
const ECC_M = {
  1: { ec: 10, blocks: [[1, 16]] },
  2: { ec: 16, blocks: [[1, 28]] },
  3: { ec: 26, blocks: [[1, 44]] },
  4: { ec: 18, blocks: [[2, 32]] },
  5: { ec: 24, blocks: [[2, 43]] },
  6: { ec: 16, blocks: [[4, 27]] },
  7: { ec: 18, blocks: [[4, 31]] },
  8: { ec: 22, blocks: [[2, 38], [2, 39]] },
  9: { ec: 22, blocks: [[3, 36], [2, 37]] },
  10: { ec: 26, blocks: [[4, 43], [1, 44]] }
};

// 每个版本的校正图形中心坐标
const ALIGN = {
  1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30],
  6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50]
};

const dataCodewords = version => ECC_M[version].blocks.reduce((n, [count, per]) => n + count * per, 0);

// ---- 纠错码（Reed-Solomon）----
function rsGenerator(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], EXP[i]);
    }
    poly = next;
  }
  return poly;
}
function rsRemainder(data, degree) {
  const gen = rsGenerator(degree);
  const res = new Uint8Array(data.length + degree);
  res.set(data);
  for (let i = 0; i < data.length; i++) {
    const factor = res[i];
    if (!factor) continue;
    for (let j = 0; j < gen.length; j++) res[i + j] ^= gfMul(gen[j], factor);
  }
  return Array.from(res.subarray(data.length));
}

// ---- 位流 ----
class BitBuffer {
  constructor() { this.bits = []; }
  push(value, length) {
    for (let i = length - 1; i >= 0; i--) this.bits.push((value >>> i) & 1);
  }
  get length() { return this.bits.length; }
  toBytes() {
    while (this.bits.length % 8) this.bits.push(0);
    const out = [];
    for (let i = 0; i < this.bits.length; i += 8) {
      let byte = 0;
      for (let j = 0; j < 8; j++) byte = (byte << 1) | this.bits[i + j];
      out.push(byte);
    }
    return out;
  }
}

// 选一个装得下的最小版本
function pickVersion(byteLength) {
  for (let version = 1; version <= 10; version++) {
    const countBits = version <= 9 ? 8 : 16;
    const needed = 4 + countBits + byteLength * 8;
    if (needed <= dataCodewords(version) * 8) return version;
  }
  throw new Error(`内容太长，超出本编码器支持范围（${byteLength} 字节）`);
}

// 组装完整码字（数据分块 + 纠错 + 交错）
function buildCodewords(bytes, version) {
  const { ec, blocks } = ECC_M[version];
  const buffer = new BitBuffer();
  buffer.push(0b0100, 4);                                  // 字节模式
  buffer.push(bytes.length, version <= 9 ? 8 : 16);        // 字符计数
  for (const byte of bytes) buffer.push(byte, 8);

  const capacityBits = dataCodewords(version) * 8;
  // 结束符最多 4 位
  for (let i = 0; i < 4 && buffer.length < capacityBits; i++) buffer.push(0, 1);
  while (buffer.length % 8) buffer.push(0, 1);

  const data = buffer.toBytes();
  // 补齐：0xEC / 0x11 交替
  const totalData = dataCodewords(version);
  for (let i = 0; data.length < totalData; i++) data.push(i % 2 === 0 ? 0xec : 0x11);

  // 分块
  const groups = [];
  let offset = 0;
  for (const [count, per] of blocks) {
    for (let i = 0; i < count; i++) {
      const chunk = data.slice(offset, offset + per);
      offset += per;
      groups.push({ data: chunk, ec: rsRemainder(chunk, ec) });
    }
  }

  // 交错：先按列取数据，再按列取纠错
  const out = [];
  const maxData = Math.max(...groups.map(g => g.data.length));
  for (let i = 0; i < maxData; i++) for (const g of groups) if (i < g.data.length) out.push(g.data[i]);
  for (let i = 0; i < ec; i++) for (const g of groups) out.push(g.ec[i]);
  return out;
}

// ---- 布点 ----
function buildMatrix(version, codewords, mask) {
  const size = version * 4 + 17;
  const modules = Array.from({ length: size }, () => new Array(size).fill(false));
  const isFunction = Array.from({ length: size }, () => new Array(size).fill(false));

  const set = (x, y, dark) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    modules[y][x] = dark;
    isFunction[y][x] = true;
  };

  // 定位图形 + 分隔符（含 -4..4 的 Chebyshev 距离判定）
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        set(cx + dx, cy + dy, dist !== 2 && dist !== 4);
      }
    }
  }

  // 定时图形
  for (let i = 0; i < size; i++) {
    if (!isFunction[6][i]) set(i, 6, i % 2 === 0);
    if (!isFunction[i][6]) set(6, i, i % 2 === 0);
  }

  // 校正图形
  // 注意：必须按「索引」排除三个定位图形的角落，
  // 不能按「该位置是否已是功能模块」来判断——校正图形的中心经常正好落在
  // 定时图形（第 6 行/列）上，那样判断会把它们全部跳过。
  // 低版本解码器对缺失的校正图形比较宽容，高版本就解不出来了。
  const centers = ALIGN[version];
  const count = centers.length;
  for (let i = 0; i < count; i++) {
    for (let j = 0; j < count; j++) {
      const isCorner = (i === 0 && j === 0) || (i === 0 && j === count - 1) || (i === count - 1 && j === 0);
      if (isCorner) continue;
      const cx = centers[i];
      const cy = centers[j];
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    }
  }

  // 预留格式信息区域（先占位，稍后写入真值）
  for (let i = 0; i <= 8; i++) {
    if (!isFunction[8][i]) set(i, 8, false);
    if (!isFunction[i][8]) set(8, i, false);
  }
  for (let i = 0; i < 8; i++) {
    if (!isFunction[8][size - 1 - i]) set(size - 1 - i, 8, false);
    if (!isFunction[size - 1 - i][8]) set(8, size - 1 - i, false);
  }
  set(8, size - 8, true);                    // 固定的深色模块

  // 版本信息（版本 7 起）
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const bits = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) !== 0;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      set(a, b, dark);
      set(b, a, dark);
    }
  }

  // 数据位：从右下角开始，两列一组蛇形填充
  let bitIndex = 0;
  const totalBits = codewords.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;              // 跳过定时列
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (isFunction[y][x] || bitIndex >= totalBits) continue;
        modules[y][x] = ((codewords[bitIndex >>> 3] >>> (7 - (bitIndex & 7))) & 1) !== 0;
        bitIndex++;
      }
    }
  }

  // 掩码（只作用于非功能模块）
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (isFunction[y][x]) continue;
      if (maskApplies(mask, x, y)) modules[y][x] = !modules[y][x];
    }
  }

  // 格式信息：纠错等级 M(00) + 掩码号，BCH(15,5)，再异或 0x5412
  const data = (0 << 3) | mask;              // 纠错等级 M 的两位是 00
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  const bits = ((data << 10) | rem) ^ 0x5412;
  const bitAt = i => ((bits >>> i) & 1) !== 0;

  for (let i = 0; i <= 5; i++) set(8, i, bitAt(i));
  set(8, 7, bitAt(6));
  set(8, 8, bitAt(7));
  set(7, 8, bitAt(8));
  for (let i = 9; i < 15; i++) set(14 - i, 8, bitAt(i));
  for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bitAt(i));
  for (let i = 8; i < 15; i++) set(8, size - 15 + i, bitAt(i));
  set(8, size - 8, true);

  return modules;
}

function maskApplies(mask, x, y) {
  switch (mask) {
    case 0: return (x + y) % 2 === 0;
    case 1: return y % 2 === 0;
    case 2: return x % 3 === 0;
    case 3: return (x + y) % 3 === 0;
    case 4: return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
    case 5: return ((x * y) % 2) + ((x * y) % 3) === 0;
    case 6: return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
    case 7: return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
    default: return false;
  }
}

// 掩码评分（规则来自规范，只影响可读性，选错也能解出来）
function penalty(modules) {
  const size = modules.length;
  let score = 0;
  const runs = line => {
    let total = 0, runLength = 1;
    for (let i = 1; i < line.length; i++) {
      if (line[i] === line[i - 1]) runLength++;
      else { if (runLength >= 5) total += 3 + (runLength - 5); runLength = 1; }
    }
    if (runLength >= 5) total += 3 + (runLength - 5);
    return total;
  };
  for (let y = 0; y < size; y++) score += runs(modules[y]);
  for (let x = 0; x < size; x++) score += runs(modules.map(row => row[x]));

  for (let y = 0; y < size - 1; y++) {
    for (let x = 0; x < size - 1; x++) {
      const v = modules[y][x];
      if (v === modules[y][x + 1] && v === modules[y + 1][x] && v === modules[y + 1][x + 1]) score += 3;
    }
  }

  const pattern = [true, false, true, true, true, false, true, false, false, false, false];
  const reversed = [...pattern].reverse();
  const matches = line => {
    let total = 0;
    for (let i = 0; i + pattern.length <= line.length; i++) {
      let forward = true, backward = true;
      for (let j = 0; j < pattern.length; j++) {
        if (line[i + j] !== pattern[j]) forward = false;
        if (line[i + j] !== reversed[j]) backward = false;
        if (!forward && !backward) break;
      }
      if (forward) total += 40;
      if (backward) total += 40;
    }
    return total;
  };
  for (let y = 0; y < size; y++) score += matches(modules[y]);
  for (let x = 0; x < size; x++) score += matches(modules.map(row => row[x]));

  let dark = 0;
  for (const row of modules) for (const cell of row) if (cell) dark++;
  const percent = (dark * 100) / (size * size);
  score += Math.floor(Math.abs(percent - 50) / 5) * 10;
  return score;
}

/** 把文本编码成 QR 矩阵（boolean[行][列]，true 表示深色） */
export function encode(text) {
  const bytes = [...new TextEncoder().encode(String(text))];
  const version = pickVersion(bytes.length);
  const codewords = buildCodewords(bytes, version);

  let best = null;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = buildMatrix(version, codewords, mask);
    const score = penalty(candidate);
    if (!best || score < best.score) best = { candidate, score, mask };
  }
  return { modules: best.candidate, version, mask: best.mask, size: best.candidate.length };
}

/** 渲染成 SVG（白底黑块，保证任何屏幕都能扫） */
export function toSvg(text, { scale = 6, margin = 4 } = {}) {
  const { modules } = encode(text);
  const size = modules.length;
  const dim = (size + margin * 2) * scale;
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${dim}" height="${dim}" viewBox="0 0 ${dim} ${dim}" shape-rendering="crispEdges">`,
    `<rect width="${dim}" height="${dim}" fill="#ffffff"/>`,
    '<path fill="#000000" d="'
  ];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (!modules[y][x]) continue;
      parts.push(`M${(x + margin) * scale} ${(y + margin) * scale}h${scale}v${scale}h-${scale}z`);
    }
  }
  parts.push('"/></svg>');
  return parts.join('');
}

/**
 * 渲染成终端字符画。
 *
 * 终端字符大约是 8×16 像素，所以要让二维码的模块是正方形，只有两种排布：
 *   style='half'  ：半块字符（▀▄█），一个字符宽 = 一个模块宽、两行模块合成一行 → 8×8 像素
 *   style='block' ：整块字符（██），两个字符宽 = 一个模块 → 16×16 像素（更大，更好扫）
 * 千万别混用：两格宽 + 半块会得到 16×8 的扁模块，比例失真。
 */
export function toTerminal(text, { margin = 2, style = 'half' } = {}) {
  const { modules } = encode(text);
  const size = modules.length;
  const blank = new Array(size + margin * 2).fill(false);
  const grid = [];
  for (let i = 0; i < margin; i++) grid.push(blank);
  for (const row of modules) grid.push([...new Array(margin).fill(false), ...row, ...new Array(margin).fill(false)]);
  for (let i = 0; i < margin; i++) grid.push(blank);

  const lines = [];
  if (style === 'block') {
    // 每个模块用两个整块字符，高宽都翻倍且保持正方形
    for (const row of grid) {
      lines.push(row.map(dark => (dark ? '██' : '  ')).join(''));
    }
    return lines;
  }
  for (let y = 0; y < grid.length; y += 2) {
    let line = '';
    for (let x = 0; x < grid[0].length; x++) {
      const top = grid[y][x];
      const bottom = y + 1 < grid.length ? grid[y + 1][x] : false;
      line += top && bottom ? '█' : top ? '▀' : bottom ? '▄' : ' ';
    }
    lines.push(line);
  }
  return lines;
}

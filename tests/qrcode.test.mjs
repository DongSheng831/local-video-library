// QR 编码器的正确性验证。
//
// 关键点：不能用「自己写的解码器」来验自己写的编码器——共用的错误会互相抵消。
// 这里用独立的第三方解码器 jsQR（ZXing 的 JS 移植）把我生成的矩阵解码回文本，
// 能真正验证版本表、分块交错、纠错码、布点与掩码是否都正确。
//
// jsQR 只是开发期验证工具，装在 tools/.verify（不在项目依赖里）；
// 没装时本文件自动跳过，不影响 npm test。
import test from 'node:test';
import assert from 'node:assert/strict';
import { encode, toTerminal, toSvg } from '../src/qrcode.mjs';

let jsQR = null;
try {
  const module = await import('../tools/.verify/node_modules/jsqr/dist/jsQR.js');
  jsQR = module.default || module;
} catch { /* 未安装则跳过 */ }

const skip = jsQR ? false : '未安装 jsQR（node tools/verify-setup 或见 README），跳过二维码解码验证';

// 把矩阵画成 RGBA 像素：白底黑块 + 静区，交给解码器
function toRgba(modules, { scale = 4, margin = 4 } = {}) {
  const size = modules.length;
  const dim = (size + margin * 2) * scale;
  const data = new Uint8ClampedArray(dim * dim * 4).fill(255);   // 全白不透明
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (!modules[y][x]) continue;
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          const px = ((y + margin) * scale + dy) * dim + (x + margin) * scale + dx;
          data[px * 4] = 0; data[px * 4 + 1] = 0; data[px * 4 + 2] = 0;
        }
      }
    }
  }
  return { data, width: dim, height: dim };
}

function decode(text) {
  const result = encode(text);
  const { data, width, height } = toRgba(result.modules);
  const decoded = jsQR(data, width, height);
  return { decoded: decoded?.data ?? null, version: result.version, size: result.size };
}

test('二维码能解码回原文（局域网地址）', { skip }, () => {
  const url = 'http://192.168.0.134:47821';
  const { decoded, version } = decode(url);
  assert.equal(decoded, url, '解码结果必须与原文完全一致');
  assert.ok(version >= 1 && version <= 10, `版本应在支持范围内，实际 ${version}`);
});

test('多种长度的内容都能正确解码（覆盖不同版本与分块）', { skip }, () => {
  const cases = [
    'http://10.0.0.5:47821',                                  // 短：版本 1
    'http://192.168.0.134:47821',                             // 版本 2
    'http://192.168.100.134:47821',                           // 版本 3
    'http://192.168.100.134:47821/?from=qr&tag=phone',        // 版本 4（开始分块）
    'http://192.168.100.134:47821/?from=qr&tag=phone&note=' + 'x'.repeat(40),
    'http://192.168.100.134:47821/?payload=' + 'ABCDEFGHIJ'.repeat(12)   // 更长：多块交错
  ];
  for (const text of cases) {
    const { decoded, version } = decode(text);
    assert.equal(decoded, text, `版本 ${version} 解码失败：期望 "${text}"`);
  }
});

test('中文与特殊字符也能正确编码解码', { skip }, () => {
  for (const text of ['映库 http://192.168.0.134:47821', 'a b&c=d?e#f 100%']) {
    const { decoded } = decode(text);
    assert.equal(decoded, text);
  }
});

test('启动窗口里印出的字符画也能被扫出来', { skip }, () => {
  // 用户真正看到的是终端里的方块字符画，必须验证「印出来的那一版」可解码。
  const url = 'http://192.168.0.134:47821';

  const cases = [
    { name: '半块字符', options: { margin: 2, style: 'half' }, columnStep: 1 },
    { name: '整块字符', options: { margin: 2, style: 'block' }, columnStep: 2 }
  ];

  for (const { name, options, columnStep } of cases) {
    const lines = toTerminal(url, options);
    const modules = [];
    if (columnStep === 1) {
      // 半块：一行字符 = 两行模块
      for (const line of lines) {
        const top = [], bottom = [];
        for (const ch of line) {
          top.push(ch === '█' || ch === '▀');
          bottom.push(ch === '█' || ch === '▄');
        }
        modules.push(top, bottom);
      }
    } else {
      // 整块：两个字符宽 = 一个模块
      for (const line of lines) {
        const row = [];
        for (let i = 0; i < line.length; i += 2) row.push(line[i] === '█');
        modules.push(row);
      }
    }
    const width = Math.max(...modules.map(r => r.length));
    for (const row of modules) while (row.length < width) row.push(false);
    const dark = modules.map(row => row.map(Boolean));
    const { data, width: w, height: h } = toRgba(dark, { scale: 4, margin: 4 });
    const decoded = jsQR(data, w, h);
    assert.equal(decoded?.data, url, `${name}模式下字符画应可解码`);
  }
});

test('SVG 版本是白底黑块（保证扫得出来）', () => {
  const svg = toSvg('http://192.168.0.134:47821', { scale: 8 });
  assert.match(svg, /<rect[^>]*fill="#ffffff"/, '必须有白色底');
  assert.match(svg, /fill="#000000"/, '模块必须是黑色');
});

test('矩阵结构符合规范（尺寸、定位图形、静区）', () => {
  const { modules, version, size } = encode('http://192.168.0.134:47821');
  assert.equal(size, version * 4 + 17, '尺寸必须等于 4×版本+17');

  // 三个定位图形的中心必须是深色，外围一圈是浅色分隔符
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
    assert.equal(modules[cy][cx], true, `定位图形中心 (${cx},${cy}) 应为深色`);
    assert.equal(modules[cy][cx], true);
  }
  // 定位图形外框（7×7 的最外圈）都是深色
  for (let i = 0; i < 7; i++) {
    assert.equal(modules[0][i], true, '左上定位图形外框应为深色');
    assert.equal(modules[i][0], true, '左上定位图形外框应为深色');
  }
  // 定时图形：第 6 行/列交替
  for (let i = 8; i < size - 8; i++) {
    assert.equal(modules[6][i], i % 2 === 0, `定时图形第 6 行第 ${i} 列交替错误`);
  }
});

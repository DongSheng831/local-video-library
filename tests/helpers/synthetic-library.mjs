// 合成测试库：在隔离的临时目录里造一批假视频记录 + 假封面/假视频文件。
// 绝不去读用户的 data 目录，也不连用户的服务。供手机端适配验证使用。
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { openStore } from '../../src/store.mjs';

// 一个极小的合法 webm（1 帧黑画面），用于让 <video> 能拿到元数据而不报错
export const TINY_WEBM = Buffer.from(
  'GkXfo0AgQoaBAUL8BAEAAABFQk9XCAF5AQAAAABbAQAA',
  'base64'
);

// 合成封面用 SVG：不用自己写 PNG 编码器，且宽高完全可控（便于验证各种比例）
export function coverSvg(width, height, hue = 210) {
  const label = `${width}x${height}`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <rect width="${width}" height="${height}" fill="hsl(${hue} 45% 32%)"/>
  <rect y="${height * 0.42}" width="${width}" height="${height * 0.16}" fill="hsl(${(hue + 40) % 360} 70% 60%)"/>
  <text x="50%" y="50%" fill="#fff" font-family="sans-serif" font-size="${Math.max(10, Math.round(width / 12))}"
        text-anchor="middle" dominant-baseline="middle">${label}</text>
</svg>`;
}

// 造一批记录：竖屏/横屏/极端比例/已收藏/长标题/多标签，覆盖手机布局的各种情况
export function makeFixtures(store, dir) {
  const videosDir = join(dir, 'videos');
  const coversDir = join(dir, 'covers');
  mkdirSync(videosDir, { recursive: true });
  mkdirSync(coversDir, { recursive: true });

  const plan = [
    { title: '横屏测试视频一', width: 1920, height: 1080, tags: ['测试', '横屏'] },
    { title: '竖屏测试视频二', width: 1080, height: 1920, tags: ['测试', '竖屏'] },
    { title: '这是一个特别特别长的标题用来验证手机上名称会怎么排版和截断', width: 1920, height: 1080, tags: ['长标题'] },
    { title: '超宽全景测试视频', width: 3000, height: 500, tags: ['极端比例'] },
    { title: '超高竖屏测试视频', width: 500, height: 3000, tags: ['极端比例', '竖屏'] },
    { title: '方形测试视频', width: 1000, height: 1000, tags: [] },
    { title: '带很多标签的测试视频', width: 1280, height: 720, tags: ['标签一', '标签二', '标签三', '标签四', '标签五'] },
    { title: '没有标签的测试视频', width: 1280, height: 720, tags: [] }
  ];

  const made = [];
  for (let i = 0; i < plan.length; i++) {
    const p = plan[i];
    const v = store.beginVideo({ originalName: `fixture-${i}.webm`, title: p.title, tags: p.tags, expectedSize: TINY_WEBM.length });
    // 落一个真实存在的媒体文件，让 /media 能返回
    writeFileSync(join(videosDir, v.id), TINY_WEBM);
    store.completeUpload(v.id);   // updateVideo 要求 state === 'ready'
    // 封面文件就是 covers/<id>（无扩展名），coverType 存的是 MIME
    writeFileSync(join(coversDir, v.id), coverSvg(p.width, p.height, 200 + i * 12));
    store.setCover(v.id, 'image/svg+xml');
    store.updateVideo(v.id, { width: p.width, height: p.height, duration: 5 + i, favorite: i % 3 === 0 });
    made.push(v.id);
  }
  // 再补一批，凑够翻页
  for (let i = 0; i < 30; i++) {
    const portrait = i % 2 === 0;
    const w = portrait ? 1080 : 1920, h = portrait ? 1920 : 1080;
    const v = store.beginVideo({ originalName: `bulk-${i}.webm`, title: `批量测试视频 ${String(i + 1).padStart(2, '0')}`, expectedSize: TINY_WEBM.length });
    writeFileSync(join(videosDir, v.id), TINY_WEBM);
    store.completeUpload(v.id);
    writeFileSync(join(coversDir, v.id), coverSvg(w, h, 150 + i * 7));
    store.setCover(v.id, 'image/svg+xml');
    store.updateVideo(v.id, { width: w, height: h, duration: 10, favorite: i % 5 === 0 });
    made.push(v.id);
  }
  return made;
}

// 合成"原图"用 PNG（Node 内置 zlib，格式可靠）。
// 之前用手写 GIF 时，一行像素塞进一个 GIF 子块会超过 255 字节上限，
// 结果被解码成全透明，验证时"看不到图"。PNG 没有这个限制。
export function solidGif(width, height, hue = 200) {
  return solidPng(width, height, hue);
}

// 生成一张纯色 + 中间亮带的 PNG
export function solidPng(width, height, hue = 200) {
  const w = Math.max(2, Math.round(width));
  const h = Math.max(2, Math.round(height));
  const [r, g, b] = hslToRgb(hue / 360, 0.45, 0.34);
  const [br, bg, bb] = hslToRgb(((hue + 40) % 360) / 360, 0.7, 0.62);
  const bandTop = Math.round(h * 0.42), bandBottom = Math.round(h * 0.58);
  // 每行：1 字节 filter(0) + w*3 字节 RGB
  const raw = Buffer.alloc(h * (1 + w * 3));
  for (let y = 0; y < h; y++) {
    const rowStart = y * (1 + w * 3);
    raw[rowStart] = 0;
    const inBand = y >= bandTop && y < bandBottom;
    for (let x = 0; x < w; x++) {
      const p = rowStart + 1 + x * 3;
      raw[p] = inBand ? br : r;
      raw[p + 1] = inBand ? bg : g;
      raw[p + 2] = inBand ? bb : b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;   // bit depth
  ihdr[9] = 2;   // color type: truecolor
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

function pngCrc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let k = 0; k < 8; k++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4); crc.writeUInt32BE(pngCrc32(Buffer.concat([typeBuf, data])));
  return Buffer.concat([len, typeBuf, data, crc]);
}
function hslToRgb(hh, ss, ll) {
  const a = ss * Math.min(ll, 1 - ll);
  const f = n => { const k = (n + hh * 12) % 12; return Math.round(255 * (ll - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)))); };
  return [f(0), f(8), f(4)];
}

// 灌入合成图片：不同比例，便于验证灯箱的缩放与叠放
export function makeImageFixtures(store, dir) {
  const originalsDir = join(dir, 'images', 'originals');
  const thumbsDir = join(dir, 'images', 'thumbnails');
  mkdirSync(originalsDir, { recursive: true });
  mkdirSync(thumbsDir, { recursive: true });
  // 用足够大的尺寸，这样「适应」和「100%」在手机屏上有明显区别，便于验证缩放
  const plan = [
    { title: '横图合成一', w: 640, h: 360 },
    { title: '竖图合成二', w: 360, h: 640 },
    { title: '方图合成三', w: 500, h: 500 },
    { title: '超宽合成四', w: 900, h: 200 },
    { title: '竖长合成五', w: 200, h: 900 }
  ];
  const made = [];
  for (let i = 0; i < plan.length; i++) {
    const p = plan[i];
    const bytes = solidGif(p.w, p.h, 180 + i * 30);
    const row = store.images.begin({ originalName: `image-${i}.gif`, title: p.title, expectedSize: bytes.length });
    // 原图与缩略图都要落盘：灯箱读原图，网格读缩略图
    writeFileSync(join(originalsDir, row.id), bytes);
    writeFileSync(join(thumbsDir, row.id), bytes);
    store.images.completeUpload(row.id, null, false);
    store.images.update(row.id, { width: p.w, height: p.h });
    made.push(row.id);
  }
  return made;
}

// 建一个隔离的临时数据目录并灌入合成数据
export function createSyntheticLibrary() {
  const dir = mkdtempSync(join(tmpdir(), 'yingku-mobile-'));
  const store = openStore(dir);
  const ids = makeFixtures(store, dir);
  const imageIds = makeImageFixtures(store, dir);
  store.close();
  return { dir, ids, imageIds, cleanup: () => { try { rmSync(dir, { recursive: true, force: true }); } catch {} } };
}

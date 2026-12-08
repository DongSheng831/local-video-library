// 映库 · 视频编码探测（只读）
//
// 用途：用 ffprobe 读出每个库内视频的编码、分辨率、帧率、时长、音轨，
//       算出「每像素每帧比特数」（bpp），用来判断哪些文件是真虚胖、值得转码。
//
// 安全约定：
//   - 只读取媒体头部信息，不解码、不转码、不写任何媒体文件。
//   - 不修改 library.sqlite。
//   - 输出报告到 audit-report.json 同目录下的 probe-report.json。
//
// 用法：
//   node scripts/probe-videos.mjs
//   node scripts/probe-videos.mjs --data data --out . --ffprobe C:\ffmpeg\bin\ffprobe.exe
import { readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { human, pickBinary, readJsonSafe } from './lib/common.mjs';
import { ffprobeJson, getSkipReason, summarize } from './lib/transcode.mjs';

function parseArgs(argv) {
  const options = { data: 'data', out: '.', ffprobe: pickBinary('ffprobe'), concurrency: 8, force: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--data') options.data = argv[++i];
    else if (argv[i] === '--out') options.out = argv[++i];
    else if (argv[i] === '--ffprobe') options.ffprobe = argv[++i];
    else if (argv[i] === '--concurrency') options.concurrency = Number(argv[++i]);
    else if (argv[i] === '--force') options.force = true;
  }
  return options;
}

const options = parseArgs(process.argv.slice(2));
const root = resolve(options.data);
const videosDir = join(root, 'videos');

function analyze(id, size, info, mtimeMs = 0) {
  const streams = info.streams || [];
  const video = streams.find(s => s.codec_type === 'video');
  const audio = streams.filter(s => s.codec_type === 'audio');
  const base = summarize(info);
  const duration = base.duration;

  // 帧率可能是 "30000/1001" 这种分数
  let fps = 0;
  const raw = video?.avg_frame_rate || video?.r_frame_rate || '';
  if (raw.includes('/')) {
    const [n, d] = raw.split('/').map(Number);
    if (d) fps = n / d;
  } else fps = Number(raw) || 0;

  const { width, height } = base;
  const totalBitrate = duration > 0 ? (size * 8) / duration : 0;
  const audioBitrate = audio.reduce((sum, s) => sum + (Number(s.bit_rate) || 0), 0);

  // 每像素每帧比特数 = 视频码率(bps) ÷ 像素率(像素/秒)。
  // 注意：megapixelsPerSecond 已经含了帧率，不能再乘 duration，否则分母会多出时长那几倍。
  const pixelsPerSecond = width * height * fps;
  const videoBitrate = Math.max(0, totalBitrate - audioBitrate);
  const bpp = pixelsPerSecond > 0 ? videoBitrate / pixelsPerSecond : 0;

  const skip = getSkipReason(base);
  return {
    id,
    size,
    mtimeMs,
    skipReason: skip?.reason || null,
    sizeHuman: human(size),
    duration: Math.round(duration),
    width,
    height,
    fps: Number(fps.toFixed(3)),
    codec: base.codec,
    profile: video?.profile || null,
    pixFmt: base.pixFmt || null,
    audioCodec: base.audioCodec,
    audioChannels: audio[0]?.channels || 0,
    audioBitrate,
    bitrateKbps: Math.round(totalBitrate / 1000),
    videoBitrateKbps: Math.round(videoBitrate / 1000),
    bpp: Number(bpp.toFixed(5)),
    megapixelsPerSecond: Number((pixelsPerSecond / 1e6).toFixed(2))
  };
}

let names;
try {
  names = readdirSync(videosDir, { withFileTypes: true }).filter(e => e.isFile()).map(e => e.name);
} catch (error) {
  console.error(`无法读取 ${videosDir}：${error.message}`);
  process.exit(1);
}

const reportPath = join(resolve(options.out), 'probe-report.json');
const prevReport = options.force ? null : readJsonSafe(reportPath);
const prevById = new Map((prevReport?.all || []).map(item => [item.id, item]));

console.log(`开始探测 ${names.length} 个视频（只读头部信息，并发 ${Math.max(1, options.concurrency)}）\n`);

const records = [];
const failures = [];
let cursor = 0, done = 0, cacheHits = 0;
const startedAt = Date.now();

async function worker() {
  while (cursor < names.length) {
    const name = names[cursor++];
    const path = join(videosDir, name);
    try {
      const st = statSync(path);
      const prev = prevById.get(name);
      if (prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs && prev.skipReason !== undefined) {
        records.push(prev);
        cacheHits++;
      } else {
        const info = await ffprobeJson(options.ffprobe, path);
        records.push(analyze(name, st.size, info, st.mtimeMs));
      }
    } catch (error) {
      failures.push({ id: name, message: String(error.message || error).slice(0, 200) });
    } finally {
      done++;
      if (done % 25 === 0 || done === names.length) {
        const rate = done / Math.max((Date.now() - startedAt) / 1000, 0.001);
        process.stdout.write(`  已探测 ${done}/${names.length}（命中缓存 ${cacheHits}，新探测 ${done - cacheHits} · ${rate.toFixed(1)} 个/秒）\n`);
      }
    }
  }
}

await Promise.all(Array.from({ length: Math.max(1, options.concurrency) }, worker));

// ---- 收益预估：H.265 目标按 bpp 上限估算，仅用于排序，不是承诺 ----
const H265_TARGET_BPP = 0.045;   // 相当于 1080p30 约 2.8 Mbps，画质不错的档位
const MIN_VIDEO_KBPS = 1000;     // 再低会出现明显块状，不往下压
const MIN_SAVING_RATIO = 0.20;   // 预计省不到 20% 的不值得动
const MIN_SIZE = 100 * 1024 * 1024;

function estimate(record) {
  if (!record.duration || !record.megapixelsPerSecond) return null;
  const targetVideoBitrate = Math.max(
    MIN_VIDEO_KBPS * 1000,
    H265_TARGET_BPP * record.megapixelsPerSecond * 1e6
  );
  const targetTotal = targetVideoBitrate + (record.audioBitrate || 128000);
  const projected = (targetTotal / 8) * record.duration;
  if (projected <= 0 || projected >= record.size) return null;
  const saved = record.size - projected;
  return { projectedSize: Math.round(projected), saved: Math.round(saved), savedRatio: Number((saved / record.size).toFixed(3)) };
}

const candidates = [];
for (const record of records) {
  // 已是高效编码的源不参与
  if (!record.codec || ['hevc', 'h265', 'av1', 'vp9'].includes(record.codec.toLowerCase())) continue;
  if (record.size < MIN_SIZE) continue;
  const estimate_ = estimate(record);
  if (!estimate_) continue;
  if (estimate_.savedRatio < MIN_SAVING_RATIO) continue;
  candidates.push({ ...record, ...estimate_ });
}
candidates.sort((a, b) => b.saved - a.saved);

const totalBytes = records.reduce((sum, r) => sum + r.size, 0);
const projectedTotal = candidates.reduce((sum, r) => sum + r.saved, 0);

const report = {
  generatedAt: new Date().toISOString(),
  videosDir,
  probed: records.length,
  failed: failures.length,
  totalBytes,
  totalHuman: human(totalBytes),
  estimatedSavingBytes: projectedTotal,
  estimatedSavingHuman: human(projectedTotal),
  targetBpp: H265_TARGET_BPP,
  all: records.sort((a, b) => b.size - a.size),
  candidates: candidates.slice(0, 60),
  failures
};

writeFileSync(join(resolve(options.out), 'probe-report.json'), JSON.stringify(report, null, 2), 'utf8');

const byCodec = new Map();
for (const record of records) {
  const key = record.codec || '未知';
  const entry = byCodec.get(key) || { count: 0, bytes: 0 };
  entry.count++; entry.bytes += record.size;
  byCodec.set(key, entry);
}

console.log('\n===== 编码分布 =====');
for (const [codec, entry] of [...byCodec].sort((a, b) => b[1].bytes - a[1].bytes)) {
  console.log(`  ${codec.padEnd(10)} ${String(entry.count).padStart(4)} 个   ${human(entry.bytes)}`);
}

console.log('\n===== 体积与预估收益 =====');
console.log(`  库总体积        ${human(totalBytes)}`);
console.log(`  值得转码        ${candidates.length} 个`);
console.log(`  预估可省        ${human(projectedTotal)}（按 bpp 上限 ${H265_TARGET_BPP} 估算，非承诺）`);

console.log('\n===== 优先转码前 20（按预估可省排序）=====');
console.log('  预估可省      体积      时长   分辨率        帧率   编码      bpp');
for (const item of candidates.slice(0, 20)) {
  console.log(`  ${human(item.saved).padStart(10)}  ${human(item.size).padStart(9)}  ${String(item.duration).padStart(5)}s  ${(item.width + 'x' + item.height).padStart(11)}  ${String(item.fps).padStart(5)}  ${String(item.codec).padEnd(7)}  ${item.bpp}`);
}

if (failures.length) {
  console.log('\n===== 探测失败 =====');
  for (const failure of failures.slice(0, 20)) console.log(`  ${failure.id}: ${failure.message}`);
}

console.log(`\n完整报告：${join(resolve(options.out), 'probe-report.json')}`);

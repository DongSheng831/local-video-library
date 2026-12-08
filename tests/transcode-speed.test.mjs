import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildEncoderArgs, buildVerifyRuns, transcodeOne } from '../scripts/lib/transcode.mjs';
import { parseArgs as parseAutoArgs } from '../scripts/auto-compress.mjs';
import { parseArgs as parseBatchArgs } from '../scripts/transcode-batch.mjs';

const FFMPEG = fileURLToPath(new URL('../tools/ffmpeg/ffmpeg.exe', import.meta.url));
const FFPROBE = fileURLToPath(new URL('../tools/ffmpeg/ffprobe.exe', import.meta.url));
const PROBE_CLI = fileURLToPath(new URL('../scripts/probe-videos.mjs', import.meta.url));

test('buildEncoderArgs 为硬件编码器生成 hvc1 参数并解锁 libx265 多核线程', () => {
  const nv = buildEncoderArgs('hevc_nvenc', 27, 'superfast');
  assert.ok(nv.includes('hevc_nvenc'));
  assert.ok(nv.includes('p2'));
  assert.ok(nv.includes('hvc1'));

  const qsv = buildEncoderArgs('hevc_qsv', 27, 'superfast');
  assert.ok(qsv.includes('hevc_qsv'));
  assert.ok(qsv.includes('nv12'));
  assert.ok(qsv.includes('hvc1'));

  const amf = buildEncoderArgs('hevc_amf', 27, 'superfast');
  assert.ok(amf.includes('hevc_amf'));
  assert.ok(amf.includes('speed'));
  assert.ok(amf.includes('hvc1'));

  const x265 = buildEncoderArgs('libx265', 27, 'superfast', { cpuThreads: 12 });
  assert.ok(x265.includes('libx265'));
  assert.ok(x265.includes('pools=12:frame-threads=4:wpp=1:pmode=0'));

  const x264 = buildEncoderArgs('libx264', 27, 'superfast');
  assert.ok(x264.includes('libx264'));
});

test('buildVerifyRuns 在 fast 模式下对长视频抽检三段，短片与 full 模式整片校验', () => {
  const full = buildVerifyRuns('a.mp4', 120, 'full');
  assert.equal(full.length, 1);
  assert.ok(full[0].includes('-threads'));

  const fastShort = buildVerifyRuns('a.mp4', 20, 'fast');
  assert.equal(fastShort.length, 1);

  const fastLong = buildVerifyRuns('a.mp4', 120, 'fast');
  assert.equal(fastLong.length, 3);
  assert.ok(fastLong[1].includes('60.00'));
  assert.ok(fastLong[2].includes('115.00'));
});

test('parseArgs 默认启用极速参数并支持 --verify-mode', () => {
  const autoDef = parseAutoArgs([]);
  assert.equal(autoDef.encoder, 'auto');
  assert.equal(autoDef.preset, 'superfast');
  assert.equal(autoDef.crf, 27);
  assert.equal(autoDef.verifyMode, 'fast');

  const autoFull = parseAutoArgs(['--verify-mode', 'full', '--encoder', 'libx265']);
  assert.equal(autoFull.verifyMode, 'full');
  assert.equal(autoFull.encoder, 'libx265');

  const batchFast = parseBatchArgs(['--verify-mode', 'fast', '--encoder', 'auto']);
  assert.equal(batchFast.verifyMode, 'fast');
  assert.equal(batchFast.encoder, 'auto');
});

test('transcodeOne 支持 encoder=auto 与 verifyMode=fast，并拒绝无效 verifyMode', { skip: !existsSync(FFMPEG) || !existsSync(FFPROBE) }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'transcode-speed-'));
  const videosDir = join(dir, 'videos');
  mkdirSync(videosDir, { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const id = '11111111-1111-4111-8111-111111111111';
  const src = join(videosDir, id);
  execFileSync(FFMPEG, [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=10:duration=2',
    '-c:v', 'libx264', '-crf', '0', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-f', 'mp4', src
  ], { windowsHide: true });

  const bad = await transcodeOne({ id, videosDir, outputPath: join(dir, 'bad.mp4'), verifyMode: 'invalid' });
  assert.equal(bad.status, 'failed');
  assert.match(bad.reason, /verify-mode/);

  const out = join(dir, 'out.mp4');
  const res = await transcodeOne({
    id, videosDir, originalName: 'clip.mp4', outputPath: out,
    ffmpeg: FFMPEG, ffprobe: FFPROBE, encoder: 'auto', preset: 'superfast', crf: 28,
    verifyMode: 'fast', allowOversize: true
  });
  assert.equal(res.status, 'produced', res.reason);
  assert.ok(res.usedEncoder);
  assert.ok(statSync(out).size > 0);
});

test('probe-videos.mjs 第二次运行命中增量缓存', { skip: !existsSync(FFPROBE) || !existsSync(FFMPEG) }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'probe-cache-'));
  const dataDir = join(dir, 'data');
  const videosDir = join(dataDir, 'videos');
  mkdirSync(videosDir, { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const sample = join(videosDir, '11111111-1111-4111-8111-111111111111');
  execFileSync(FFMPEG, [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=128x72:rate=10:duration=1',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-f', 'mp4', sample
  ], { windowsHide: true });

  const first = execFileSync(process.execPath, [PROBE_CLI, '--data', dataDir, '--out', dir, '--ffprobe', FFPROBE], { encoding: 'utf8', windowsHide: true });
  assert.match(first, /新探测 1/);
  const report = JSON.parse(readFileSync(join(dir, 'probe-report.json'), 'utf8'));
  assert.equal(report.all.length, 1);
  assert.ok(report.all[0].mtimeMs > 0);
  assert.equal(report.all[0].skipReason, null);

  const second = execFileSync(process.execPath, [PROBE_CLI, '--data', dataDir, '--out', dir, '--ffprobe', FFPROBE], { encoding: 'utf8', windowsHide: true });
  assert.match(second, /命中缓存 1/);
});

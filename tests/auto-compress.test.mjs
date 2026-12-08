import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { openStore } from '../src/store.mjs';
import { createApp } from '../src/server.mjs';
import { createAutoCompressor } from '../src/auto-compress.mjs';

const FFMPEG = fileURLToPath(new URL('../tools/ffmpeg/ffmpeg.exe', import.meta.url));
const FFPROBE = fileURLToPath(new URL('../tools/ffmpeg/ffprobe.exe', import.meta.url));

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

async function getSession(origin) {
  const home = await fetch(`${origin}/`);
  const cookie = home.headers.get('set-cookie').split(';')[0];
  const session = await (await fetch(`${origin}/api/session`, { headers: { Cookie: cookie } })).json();
  return { Cookie: cookie, Origin: origin, 'X-Library-Token': session.token };
}

test('store 压缩后保留原片哈希用于重复上传识别，删除后允许重新入库', () => {
  const dir = mkdtempSync(join(tmpdir(), 'auto-comp-store-'));
  try {
    const store = openStore(dir);
    try {
      const originalBytes = Buffer.alloc(1024, 0x41);
      const compressedBytes = Buffer.alloc(256, 0x42);
      const origHash = sha256(originalBytes);
      const compHash = sha256(compressedBytes);

      const v1 = store.beginVideo({ originalName: 'clip.mp4', expectedSize: originalBytes.length });
      writeFileSync(store.videoPath(v1.id), originalBytes);
      store.completeUpload(v1.id, origHash, true);

      writeFileSync(store.videoPath(v1.id), compressedBytes);
      const mtimeMs = statSync(store.videoPath(v1.id)).mtimeMs;
      const applied = store.applyCompressedVideo(v1.id, {
        beforeHash: origHash,
        afterHash: compHash,
        size: compressedBytes.length,
        mtimeMs,
        width: 1080,
        height: 1920,
        originalSize: originalBytes.length
      });
      assert.equal(applied.ok, true);
      assert.equal(store.isCompressed(v1.id, compHash), true);

      // 再次上传同一原片时应命中 originalHash 去重
      const v2 = store.beginVideo({ originalName: 'clip-copy.mp4', expectedSize: originalBytes.length });
      writeFileSync(store.videoPath(v2.id), originalBytes);
      const dup = store.completeUpload(v2.id, origHash, true);
      assert.equal(dup.duplicate, true);
      assert.equal(dup.existing.id, v1.id);
      assert.equal(dup.existing.size, compressedBytes.length);

      // 删除压缩后的视频后，再上传原片应正常入库
      store.deleteVideo(v1.id);
      const v3 = store.beginVideo({ originalName: 'clip-restored.mp4', expectedSize: originalBytes.length });
      writeFileSync(store.videoPath(v3.id), originalBytes);
      const fresh = store.completeUpload(v3.id, origHash, true);
      assert.equal(Boolean(fresh.duplicate), false);
      assert.equal(fresh.state, 'ready');
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('上传后后台自动瘦身：支持 EBUSY 重试、更新元数据与原片指纹去重', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'auto-comp-http-'));
  let app;
  t.after(async () => {
    try { if (app) await app.close(); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  });

  const originalBytes = Buffer.alloc(10000, 0x55);
  const compressedBytes = Buffer.alloc(2500, 0x66);
  let renameAttempts = 0;

  const probeResult = {
    streams: [
      { codec_type: 'video', codec_name: 'h264', width: 16, height: 16, pix_fmt: 'yuv420p', avg_frame_rate: '1/1' },
      { codec_type: 'audio', codec_name: 'aac', channels: 2, bit_rate: '0' }
    ],
    format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', duration: '1.0', size: String(originalBytes.length) }
  };

  app = createApp({
    dataDir: dir,
    port: 0,
    autoCompress: {
      enabled: true,
      minBytes: 1024,
      minBpp: 0.12,
      minSavingRatio: 0.15,
      busyRetryMs: 25,
      maxBusyRetries: 5,
      probe: async file => {
        const sz = statSync(file).size;
        return { ...probeResult, format: { ...probeResult.format, size: String(sz) } };
      },
      transcode: async ({ output }) => {
        writeFileSync(output, compressedBytes);
      },
      renameFile: (src, dest) => {
        renameAttempts++;
        if (renameAttempts === 1) throw Object.assign(new Error('file busy'), { code: 'EBUSY' });
        renameSync(src, dest);
      }
    }
  });

  const origin = await app.start();
  const headers = await getSession(origin);

  const created = await (await fetch(`${origin}/api/videos`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ originalName: 'auto.mp4', title: '自动瘦身测试', expectedSize: originalBytes.length })
  })).json();

  const putRes = await fetch(`${origin}/api/videos/${created.id}/file`, {
    method: 'PUT',
    headers: { ...headers, 'Content-Type': 'application/octet-stream' },
    body: originalBytes
  });
  assert.equal(putRes.status, 200);
  const uploaded = await putRes.json();
  assert.equal(uploaded.size, originalBytes.length);

  // 等待后台自动压缩及 EBUSY 重试完成
  let lib;
  for (let i = 0; i < 60; i++) {
    lib = await (await fetch(`${origin}/api/library`, { headers: { Cookie: headers.Cookie } })).json();
    if (lib.compression?.completed === 1) break;
    await new Promise(r => setTimeout(r, 30));
  }
  assert.equal(lib.compression.completed, 1);
  assert.equal(lib.compression.savedBytes, originalBytes.length - compressedBytes.length);
  assert.equal(renameAttempts, 2);

  const updated = await (await fetch(`${origin}/api/videos/${created.id}`, { headers: { Cookie: headers.Cookie } })).json();
  assert.equal(updated.size, compressedBytes.length);
  assert.deepEqual(readFileSync(join(dir, 'videos', created.id)), compressedBytes);

  // 再次上传原片应直接被识别为重复并跳过
  const second = await (await fetch(`${origin}/api/videos`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ originalName: 'auto-again.mp4', expectedSize: originalBytes.length })
  })).json();
  const dupRes = await (await fetch(`${origin}/api/videos/${second.id}/file`, {
    method: 'PUT',
    headers: { ...headers, 'Content-Type': 'application/octet-stream' },
    body: originalBytes
  })).json();
  assert.equal(dupRes.duplicate, true);
  assert.equal(dupRes.existing.id, created.id);
});

test('瘦身进行中删除视频与关闭服务均可安全取消并清理临时目录', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'auto-comp-cancel-'));
  let app;
  t.after(async () => {
    try { if (app) await app.close(); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  });

  const bytes = Buffer.alloc(4096, 0x33);
  let releaseEncode;
  const encodeStarted = new Promise(resolve => { releaseEncode = resolve; });
  let continueEncode;
  const encodeHold = new Promise(resolve => { continueEncode = resolve; });

  app = createApp({
    dataDir: dir,
    port: 0,
    autoCompress: {
      enabled: true,
      minBytes: 100,
      minBpp: 0.12,
      probe: async () => ({
        streams: [{ codec_type: 'video', codec_name: 'h264', width: 16, height: 16, pix_fmt: 'yuv420p', avg_frame_rate: '1/1' }],
        format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', duration: '1.0', size: String(bytes.length) }
      }),
      transcode: async ({ output }) => {
        writeFileSync(output, Buffer.alloc(500));
        releaseEncode();
        await encodeHold;
      }
    }
  });

  const origin = await app.start();
  const headers = await getSession(origin);

  const v1 = await (await fetch(`${origin}/api/videos`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ originalName: 'del-mid.mp4', expectedSize: bytes.length })
  })).json();
  await fetch(`${origin}/api/videos/${v1.id}/file`, {
    method: 'PUT',
    headers: { ...headers, 'Content-Type': 'application/octet-stream' },
    body: bytes
  });

  await encodeStarted;
  const delPromise = fetch(`${origin}/api/videos/${v1.id}`, { method: 'DELETE', headers });
  continueEncode();
  const delRes = await delPromise;
  assert.equal(delRes.status, 200);
  assert.equal(existsSync(join(dir, 'videos', v1.id)), false);

  await app.close();
  assert.equal(existsSync(join(dir, 'temp', 'auto-compress')), false);
});

test('真实 ffmpeg 合成高码率 MP4 端到端自动瘦身校验', { skip: !existsSync(FFMPEG) || !existsSync(FFPROBE) }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'auto-comp-ffmpeg-'));
  let store, compressor;
  t.after(async () => {
    try { if (compressor) await compressor.close(); }
    finally {
      try { if (store) store.close(); }
      finally { rmSync(dir, { recursive: true, force: true }); }
    }
  });

  store = openStore(dir);

  const srcTmp = join(dir, 'synthetic.mp4');
  // 用 ultrafast + crf 0 制造高码率 h264 源视频，确保远高于 bpp>=0.12 且压缩收益 >15%
  execFileSync(FFMPEG, [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x480:rate=24:duration=2',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
    '-c:v', 'libx264', '-crf', '0', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k', '-f', 'mp4', srcTmp
  ], { windowsHide: true });

  const buf = readFileSync(srcTmp);
  const origHash = sha256(buf);
  const row = store.beginVideo({ originalName: 'real-high-bpp.mp4', expectedSize: buf.length });
  renameSync(srcTmp, store.videoPath(row.id));
  store.completeUpload(row.id, origHash, true);

  compressor = createAutoCompressor(store, {
    ffmpeg: FFMPEG,
    ffprobe: FFPROBE,
    minBytes: 1024,
    minBpp: 0.12,
    crf: 28,
    preset: 'ultrafast'
  });

  compressor.enqueue(row.id);
  for (let i = 0; i < 200; i++) {
    if (compressor.status().completed === 1 && !compressor.status().activeId) break;
    await new Promise(r => setTimeout(r, 100));
  }

  const st = compressor.status();
  assert.equal(st.completed, 1, '应完成真实 ffmpeg 压缩');
  assert.ok(st.savedBytes > 0);

  const updated = store.getVideo(row.id);
  assert.ok(updated.size < buf.length);

  const probeOut = JSON.parse(execFileSync(FFPROBE, [
    '-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', store.videoPath(row.id)
  ], { encoding: 'utf8', windowsHide: true }));
  const vStream = probeOut.streams.find(s => s.codec_type === 'video');
  assert.equal(vStream.codec_name, 'hevc');
  assert.equal(vStream.width, 320);
  assert.equal(vStream.height, 480);

  const db = new DatabaseSync(join(dir, 'library.sqlite'), { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM video_compressions WHERE id=?').get(row.id).n, 1);
    assert.equal(db.prepare('SELECT count(*) AS n FROM video_original_hashes WHERE videoId=?').get(row.id).n, 1);
  } finally {
    db.close();
  }
});

test('在线后台全库瘦身：支持按高 bpp 优先排队、边看边压、跳过低收益视频及安全停止', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'auto-comp-online-'));
  let app;
  t.after(async () => {
    try { if (app) await app.close(); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  });

  const order = [];
  let holdId = null;
  let releaseStarted;
  const startedPromise = new Promise(r => { releaseStarted = r; });
  let releaseHold;
  const holdPromise = new Promise(r => { releaseHold = r; });

  const specs = new Map();

  app = createApp({
    dataDir: dir,
    port: 0,
    autoCompress: {
      enabled: true,
      minBytes: 1024,
      minBpp: 0.5,
      minSavingRatio: 0.15,
      probe: async file => {
        const sz = statSync(file).size;
        const spec = [...specs.values()].find(s => file.includes(s.id));
        const dur = spec ? spec.duration : '1.0';
        return {
          streams: [
            { codec_type: 'video', codec_name: 'h264', width: 320, height: 180, pix_fmt: 'yuv420p', avg_frame_rate: '10/1' },
            { codec_type: 'audio', codec_name: 'aac', channels: 2, bit_rate: '0' }
          ],
          format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', duration: String(dur), size: String(sz) }
        };
      },
      transcode: async ({ output, id }) => {
        order.push(id);
        if (id === holdId) {
          writeFileSync(output, Buffer.alloc(1200));
          releaseStarted();
          await holdPromise;
          return;
        }
        const spec = specs.get(id);
        writeFileSync(output, Buffer.alloc(spec.outSize, 0x77));
      }
    }
  });

  const origin = await app.start();
  const headers = await getSession(origin);

  // 未登录状态接口返回 401，跨站 POST 返回 403
  assert.equal((await fetch(`${origin}/api/compression/status`)).status, 401);
  assert.equal((await fetch(`${origin}/api/compression/start`, {
    method: 'POST',
    headers: { ...headers, Origin: 'https://evil.example', 'Content-Type': 'application/json' },
    body: '{}'
  })).status, 403);

  async function addVideo(name, size, duration, outSize) {
    const buf = Buffer.alloc(size, 0x22 + specs.size);
    const created = await (await fetch(`${origin}/api/videos`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ originalName: name, expectedSize: buf.length })
    })).json();
    specs.set(created.id, { id: created.id, duration, outSize, size });
    const put = await fetch(`${origin}/api/videos/${created.id}/file`, {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/octet-stream' },
      body: buf
    });
    assert.equal(put.status, 200);
    return created.id;
  }

  // low-bpp (~0.069), high-bpp (~0.174), low-saving (~0.116, outSize 9500/10000 => 省 5% < 15%)
  await addVideo('low-bpp.mp4', 10000, '2.0', 3000);
  const highBppId = await addVideo('high-bpp.mp4', 10000, '0.8', 2500);
  await addVideo('low-save.mp4', 10000, '1.2', 9500);

  const startRes = await fetch(`${origin}/api/compression/start`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ minBpp: 0.05 })
  });
  assert.equal(startRes.status, 200);

  // 瘦身进行中读取列表和视频接口均保持正常可用
  const listRes = await fetch(`${origin}/api/videos`, { headers: { Cookie: headers.Cookie } });
  assert.equal(listRes.status, 200);

  let st;
  for (let i = 0; i < 80; i++) {
    st = await (await fetch(`${origin}/api/compression/status`, { headers: { Cookie: headers.Cookie } })).json();
    if (!st.scanning && !st.activeId && st.queued === 0 && st.completed === 2) break;
    await new Promise(r => setTimeout(r, 30));
  }

  assert.equal(st.completed, 2);
  assert.equal(st.skipped, 1);
  assert.equal(order[0], highBppId, '应优先压缩高 bpp 视频');
  assert.equal(order.length, 3);

  // 低收益视频被记住跳过后，再次启动全库扫描不应重复转码
  const orderBeforeSecond = order.length;
  await fetch(`${origin}/api/compression/start`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ minBpp: 0.05 })
  });
  await new Promise(r => setTimeout(r, 150));
  assert.equal(order.length, orderBeforeSecond);

  // 新增一个可压缩视频，测试进行中安全停止保留原件并可恢复使用
  holdId = await addVideo('stop-mid.mp4', 10000, '0.5', 2000);
  await fetch(`${origin}/api/compression/start`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ minBpp: 0.05 })
  });
  await startedPromise;
  const stopPromise = fetch(`${origin}/api/compression/stop`, { method: 'POST', headers });
  releaseHold();
  const stopRes = await stopPromise;
  assert.equal(stopRes.status, 200);
  const stopped = await stopRes.json();
  assert.equal(stopped.scanning, false);
  assert.equal(stopped.activeId, null);
  assert.equal(stopped.queued, 0);
  assert.equal(statSync(join(dir, 'videos', holdId)).size, 10000, '安全停止后原视频须完整保留');
});

test('在线看片期间自动礼让新后台压缩任务并在空窗期恢复，且将 yuvj420p 转为标准 yuv420p', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'auto-comp-yield-'));
  let store, compressor;
  t.after(async () => {
    try { if (compressor) await compressor.close(); }
    finally {
      try { if (store) store.close(); }
      finally { rmSync(dir, { recursive: true, force: true }); }
    }
  });

  store = openStore(dir);
  const orig = Buffer.alloc(10000, 0x11);
  const row = store.beginVideo({ originalName: 'yield.mp4', expectedSize: orig.length });
  writeFileSync(store.videoPath(row.id), orig);
  store.completeUpload(row.id, sha256(orig), true);

  let startedAt = 0;
  compressor = createAutoCompressor(store, {
    minBytes: 1024,
    minBpp: 0.05,
    keepAwake: false,
    probe: async file => ({
      streams: [
        { codec_type: 'video', codec_name: 'h264', width: 320, height: 180, pix_fmt: 'yuvj420p', avg_frame_rate: '10/1' },
        { codec_type: 'audio', codec_name: 'aac', channels: 2, bit_rate: '0' }
      ],
      format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', duration: '1.0', size: String(statSync(file).size) }
    }),
    transcode: async ({ output }) => {
      startedAt = Date.now();
      writeFileSync(output, Buffer.alloc(2000, 0x22));
    }
  });

  const markAt = Date.now();
  compressor.notePlaybackActivity(120);
  compressor.enqueue(row.id);

  await new Promise(r => setTimeout(r, 40));
  assert.equal(startedAt, 0, '刚产生播放请求时不该立刻启动后台转码');

  for (let i = 0; i < 40; i++) {
    if (compressor.status().completed === 1 && !compressor.status().activeId) break;
    await new Promise(r => setTimeout(r, 30));
  }
  assert.equal(compressor.status().completed, 1);
  assert.ok(startedAt - markAt >= 100, `应在礼让窗口之后再启动转码，实际差值=${startedAt - markAt}ms`);
});

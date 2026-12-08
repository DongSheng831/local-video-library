import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  computeVideoWork, createBatchEtaEstimator, createByteEtaEstimator,
  formatClockTime, formatEtaShort, readCalibration, writeCalibration
} from '../scripts/lib/transcode-eta.mjs';
import { openStore } from '../src/store.mjs';
import { createAutoCompressor } from '../src/auto-compress.mjs';

const sha = buf => createHash('sha256').update(buf).digest('hex');

test('computeVideoWork 按像素工作量折算，缺元数据时有兜底', () => {
  const base = computeVideoWork({ duration: 60, width: 1920, height: 1080, fps: 30 });
  assert.ok(Math.abs(base - 60) < 0.01);
  const uhd = computeVideoWork({ duration: 60, width: 3840, height: 2160, fps: 60 });
  assert.ok(Math.abs(uhd / base - 8) < 0.01);
  const hd = computeVideoWork({ duration: 60, width: 1280, height: 720, fps: 30 });
  assert.ok(Math.abs(hd / base - 0.444) < 0.01);
  assert.ok(computeVideoWork({ duration: 60, width: 1920, height: 1080, fps: 30, bpp: 0.4 }) > base);
  assert.ok(computeVideoWork({}) > 0);
  assert.ok(computeVideoWork({ size: 50 * 1024 * 1024 }) > 1);
});

function simulate(est, clock, item, rate, overhead) {
  const encSec = item.work / rate;
  est.startItem(item.id, { ...item.info }, clock.t);
  for (let i = 1; i <= 10; i++) {
    clock.t += (encSec / 10) * 1000;
    est.updateEncodeProgress(item.info.duration * i / 10, item.info.duration, clock.t);
  }
  est.startVerify(clock.t);
  clock.t += encSec * overhead * 1000;
  est.finishItem({ id: item.id, encodeMs: encSec * 1000, totalMs: encSec * (1 + overhead) * 1000 }, clock.t);
}

test('混合分辨率队列：完成首个视频后剩余时间误差小于 10%，并学到非编码开销', () => {
  const clock = { t: 1_000_000 };
  const rate = 10, overhead = 0.25;
  const mk = (id, info) => ({ id, info, work: computeVideoWork(info) });
  const items = [
    mk('a', { duration: 600, width: 1280, height: 720, fps: 30 }),
    mk('b', { duration: 600, width: 1280, height: 720, fps: 30 }),
    mk('c', { duration: 600, width: 3840, height: 2160, fps: 60 }),
    mk('d', { duration: 600, width: 3840, height: 2160, fps: 60 })
  ];
  const est = createBatchEtaEstimator({ items: items.map(i => ({ id: i.id, work: i.work })), now: () => clock.t });
  simulate(est, clock, items[0], rate, overhead);
  const trueRemaining = items.slice(1).reduce((s, i) => s + (i.work / rate) * (1 + overhead), 0);
  const got = est.estimate(clock.t).remainingSec;
  assert.ok(Math.abs(got - trueRemaining) / trueRemaining < 0.1, `估算 ${got}s，实际 ${trueRemaining}s`);
  simulate(est, clock, items[1], rate, overhead);
  simulate(est, clock, items[2], rate, overhead);
  assert.ok(Math.abs(est.exportCalibration().overheadRatio - overhead) < 0.02);
});

test('速度中途下降 35% 时估算会自适应而不是一直沿用旧均值', () => {
  const clock = { t: 5_000_000 };
  const info = { duration: 1200, width: 1920, height: 1080, fps: 30 };
  const work = computeVideoWork(info);
  const est = createBatchEtaEstimator({ items: [{ id: 'x', work }], initialCalibration: { encodeRate: 10, overheadRatio: 0.2 }, now: () => clock.t });
  est.startItem('x', info, clock.t);
  let doneRatio = 0;
  let last;
  for (let sec = 1; sec <= 120; sec++) {
    clock.t += 1000;
    const speed = sec <= 30 ? 10 : 6.5;
    doneRatio += speed / work;
    est.updateEncodeProgress(doneRatio * info.duration, info.duration, clock.t);
    last = est.estimate(clock.t);
  }
  const trueRemaining = ((1 - doneRatio) * work) / 6.5 * 1.2;
  assert.ok(Math.abs(last.remainingSec - trueRemaining) / trueRemaining < 0.25, `估算 ${last.remainingSec}s，实际 ${trueRemaining}s`);
});

test('校准文件可读写，坏文件不会抛错', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eta-cal-'));
  try {
    const file = join(dir, 'nested', 'cal.json');
    assert.equal(readCalibration(file, 'k'), null);
    writeCalibration(file, 'k', { encodeRate: 12.5, overheadRatio: 0.3, samples: 2 });
    assert.equal(readCalibration(file, 'k').encodeRate, 12.5);
    assert.equal(readCalibration(file, 'other'), null);
    writeFileSync(file, '{坏');
    assert.equal(readCalibration(file, 'k'), null);
    writeCalibration(file, 'k', null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('备份拷贝估算：首个文件不乱跳，缓存突发后仍能收敛到真实速度', () => {
  const MB = 1024 * 1024;
  const eta = createByteEtaEstimator();
  const total = 4000 * MB;
  eta.start(total, 0);
  assert.equal(eta.update(100 * MB, 1000).remainingSec, null);
  let last;
  for (let s = 2; s <= 40; s++) last = eta.update(Math.min(total, 200 * MB + (s - 1) * 20 * MB), s * 1000);
  const bytesDone = 200 * MB + 39 * 20 * MB;
  const trueRemaining = (total - bytesDone) / (20 * MB);
  assert.ok(Math.abs(last.remainingSec - trueRemaining) / trueRemaining < 0.25, `估算 ${last.remainingSec}s，实际 ${trueRemaining}s`);
});

test('格式化辅助函数', () => {
  assert.equal(formatEtaShort(45), '45s');
  assert.equal(formatEtaShort(28 * 60), '28m');
  assert.equal(formatEtaShort(4320), '1h 12m');
  assert.match(formatClockTime(Date.now()), /^\d{2}:\d{2}$/);
});

test('在线后台瘦身 status 暴露预计剩余时间，空闲时清空', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'auto-comp-eta-'));
  let store, compressor;
  t.after(async () => {
    try { if (compressor) await compressor.close(); }
    finally { try { if (store) store.close(); } finally { rmSync(dir, { recursive: true, force: true }); } }
  });
  store = openStore(dir);
  const ids = [];
  for (const fill of [0x11, 0x12]) {
    const buf = Buffer.alloc(10000, fill);
    const row = store.beginVideo({ originalName: `v${fill}.mp4`, expectedSize: buf.length });
    writeFileSync(store.videoPath(row.id), buf);
    store.completeUpload(row.id, sha(buf), true);
    ids.push(row.id);
  }
  let releaseHold; const hold = new Promise(r => { releaseHold = r; });
  let calls = 0;
  compressor = createAutoCompressor(store, {
    minBytes: 1024, minBpp: 0.05, keepAwake: false,
    probe: async file => ({
      streams: [
        { codec_type: 'video', codec_name: 'h264', width: 320, height: 180, pix_fmt: 'yuv420p', avg_frame_rate: '10/1' },
        { codec_type: 'audio', codec_name: 'aac', channels: 2, bit_rate: '0' }
      ],
      format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', duration: '1.0', size: String(10000) }
    }),
    transcode: async ({ output }) => {
      calls++;
      if (calls === 1) await new Promise(r => setTimeout(r, 150));
      else await hold;
      writeFileSync(output, Buffer.alloc(2000, 0x22 + calls));
    }
  });
  compressor.enqueue(ids[0]);
  compressor.enqueue(ids[1]);
  let st;
  for (let i = 0; i < 100; i++) {
    st = compressor.status();
    if (calls === 2 && Number.isFinite(st.etaSeconds)) break;
    await new Promise(r => setTimeout(r, 30));
  }
  assert.ok(Number.isFinite(st.etaSeconds) && st.etaSeconds >= 0, '进行中应有预计剩余秒数');
  assert.ok(Number.isFinite(st.estimatedEndAt));
  assert.equal(st.activeStage, 'encode');
  releaseHold();
  for (let i = 0; i < 100; i++) {
    st = compressor.status();
    if (st.completed === 2 && !st.activeId) break;
    await new Promise(r => setTimeout(r, 30));
  }
  assert.equal(st.completed, 2);
  assert.equal(st.etaSeconds, null);
  assert.equal(st.activeStage, null);
});

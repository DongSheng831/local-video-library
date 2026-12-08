// 视频瘦身预计时间估算：按「像素工作量」折算，并把解码校验、哈希、探测等非编码开销一并算进去。
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const REF_PPS = 1920 * 1080 * 30;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const pos = v => Number.isFinite(Number(v)) && Number(v) > 0;

export function computeVideoWork({ duration, width, height, fps, bpp, size } = {}) {
  const dur = pos(duration) ? Number(duration) : (pos(size) ? Number(size) / (512 * 1024) : 1);
  const w = pos(width) ? Number(width) : 1920;
  const h = pos(height) ? Number(height) : 1080;
  const f = clamp(pos(fps) ? Number(fps) : 30, 10, 120);
  const complexity = pos(bpp) ? clamp((Number(bpp) / 0.10) ** 0.2, 0.85, 1.25) : 1;
  return Math.max(0.01, dur * ((w * h * f) / REF_PPS) * complexity);
}

function ewma(prev, next, alpha) {
  return prev > 0 ? prev + alpha * (next - prev) : next;
}

export function createBatchEtaEstimator({ items = [], initialCalibration = null, now = () => Date.now() } = {}) {
  const pending = new Map();
  const cal = initialCalibration || {};
  let encodeRate = pos(cal.encodeRate) ? Number(cal.encodeRate) : null;
  let overheadRatio = pos(cal.overheadRatio) ? clamp(Number(cal.overheadRatio), 0.04, 0.85) : 0.22;
  let verifyRate = pos(cal.verifyRate) ? Number(cal.verifyRate) : null;
  const fixedPerVideoSec = pos(cal.fixedPerVideoSec) ? clamp(Number(cal.fixedPerVideoSec), 0.2, 15) : 1.2;
  const hadCalibration = encodeRate !== null;
  let completedCount = 0;
  let active = null;
  let smoothedEtaSec = null;
  let lastEstimateAt = 0;

  const toItem = it => ({ id: it.id, work: pos(it.work) ? Number(it.work) : computeVideoWork(it) });
  function setQueue(list = []) {
    pending.clear();
    for (const it of list) if (it?.id) pending.set(it.id, toItem(it));
    smoothedEtaSec = null;
  }
  setQueue(items);

  return {
    setQueue,
    addItem(it) { if (it?.id) pending.set(it.id, toItem(it)); },
    removeItem(id) { pending.delete(id); if (active?.id === id) active = null; },
    startItem(id, info = null, ts = now()) {
      const queued = pending.get(id);
      pending.delete(id);
      const work = info ? computeVideoWork(info) : (queued?.work || 1);
      active = { id, work, stage: 'encode', doneRatio: 0, encodeStartedAt: ts, encodeWallSec: 0, verifyStartedAt: 0, itemStartedAt: ts, liveSamples: [{ t: ts, w: 0 }] };
    },
    updateEncodeProgress(doneSec, totalSec, ts = now()) {
      if (!active || active.stage !== 'encode') return;
      active.doneRatio = totalSec > 0 ? clamp(doneSec / totalSec, 0, 1) : 0;
      active.liveSamples.push({ t: ts, w: active.work * active.doneRatio });
      while (active.liveSamples.length > 2 && ts - active.liveSamples[0].t > 45000) active.liveSamples.shift();
    },
    startVerify(ts = now()) {
      if (!active) return;
      active.encodeWallSec = Math.max(0.05, (ts - active.encodeStartedAt) / 1000);
      active.stage = 'verify';
      active.verifyStartedAt = ts;
      active.doneRatio = 1;
    },
    finishItem({ id, encodeMs = null, verifyMs = null, totalMs = null, skipped = false } = {}, ts = now()) {
      pending.delete(id);
      const a = active && (!id || active.id === id) ? active : null;
      if (a && !skipped && pos(a.work)) {
        const encSec = pos(encodeMs) ? encodeMs / 1000 : (a.encodeWallSec || (ts - a.encodeStartedAt) / 1000);
        if (encSec > 0.05) {
          const alpha = completedCount === 0 && !hadCalibration ? 1 : 0.35;
          encodeRate = ewma(encodeRate, a.work / encSec, alpha);
          const totSec = pos(totalMs) ? totalMs / 1000 : Math.max(encSec, (ts - a.itemStartedAt) / 1000);
          const verSec = pos(verifyMs) ? verifyMs / 1000 : (a.verifyStartedAt ? Math.max(0, (ts - a.verifyStartedAt) / 1000) : 0);
          const nonEnc = Math.max(verSec, totSec - encSec);
          const alphaO = completedCount === 0 ? 0.6 : 0.35;
          overheadRatio = clamp(ewma(overheadRatio, nonEnc / encSec, alphaO), 0.04, 0.85);
          if (verSec >= 0.05) verifyRate = ewma(verifyRate, a.work / verSec, 0.35);
          completedCount++;
        }
      }
      if (a) active = null;
    },
    estimate(ts = now()) {
      let liveRate = null, videoElapsed = 0;
      if (active?.stage === 'encode') {
        videoElapsed = (ts - active.encodeStartedAt) / 1000;
        const s = active.liveSamples;
        const first = s[0], last = s[s.length - 1];
        const dt = (last.t - first.t) / 1000, dw = last.w - first.w;
        const winRate = dt >= 4 && dw > 0 ? dw / dt : null;
        const avgRate = videoElapsed >= 4 && active.doneRatio >= 0.005 ? (active.work * active.doneRatio) / videoElapsed : null;
        if (winRate && avgRate && videoElapsed >= 15) liveRate = 0.65 * winRate + 0.35 * avgRate;
        else liveRate = winRate || avgRate;
      }
      let rate = null;
      if (encodeRate && liveRate) {
        const w = completedCount > 0 || hadCalibration ? clamp(videoElapsed / 90, 0.2, 0.55) : clamp(videoElapsed / 30, 0.35, 0.85);
        rate = (1 - w) * encodeRate + w * liveRate;
      } else rate = encodeRate || liveRate || null;
      if (!rate) return { remainingSec: null, activeRemainingSec: null, estimatedEndAt: null, effectiveEncodeRate: null, overheadRatio };
      let activeRemaining = 0;
      if (active?.stage === 'encode') {
        activeRemaining = (active.work * (1 - active.doneRatio)) / rate + (active.work / rate) * overheadRatio + fixedPerVideoSec;
      } else if (active?.stage === 'verify') {
        const est = verifyRate ? active.work / verifyRate : Math.max(1, (active.encodeWallSec || active.work / rate) * overheadRatio);
        activeRemaining = Math.max(1, est - Math.max(0, (ts - active.verifyStartedAt) / 1000));
      }
      let queuedWork = 0;
      for (const it of pending.values()) queuedWork += it.work;
      const queuedRemaining = (queuedWork / rate) * (1 + overheadRatio) + pending.size * fixedPerVideoSec;
      const rawTotal = Math.max(0, activeRemaining + queuedRemaining);
      if (smoothedEtaSec === null) smoothedEtaSec = rawTotal;
      else {
        const dt = Math.max(0, (ts - lastEstimateAt) / 1000);
        const predicted = Math.max(0, smoothedEtaSec - dt);
        if (Math.abs(rawTotal - predicted) / Math.max(60, predicted) > 0.35) smoothedEtaSec = rawTotal;
        else smoothedEtaSec = predicted + clamp(dt / 25, 0.08, 0.45) * (rawTotal - predicted);
      }
      lastEstimateAt = ts;
      return { remainingSec: Math.round(smoothedEtaSec), activeRemainingSec: Math.round(activeRemaining), estimatedEndAt: Math.round(ts + smoothedEtaSec * 1000), effectiveEncodeRate: rate, overheadRatio };
    },
    exportCalibration() {
      if (!(encodeRate > 0)) return null;
      return { encodeRate, overheadRatio, verifyRate, fixedPerVideoSec, samples: completedCount + (cal.samples || 0), updatedAt: now() };
    }
  };
}

export function createByteEtaEstimator({ totalBytes = 0, windowMs = 30000, now = () => Date.now() } = {}) {
  let total = totalBytes, startedAt = null, baseBytes = 0, samples = [], smoothed = null, lastAt = 0;
  return {
    start(bytes = total, ts = now(), startBytes = 0) { total = bytes; startedAt = ts; baseBytes = startBytes; samples = [{ t: ts, b: startBytes }]; smoothed = null; },
    update(bytesDone, ts = now()) {
      if (startedAt === null) this.start(total, ts);
      samples.push({ t: ts, b: bytesDone });
      while (samples.length > 2 && ts - samples[0].t > windowMs) samples.shift();
      const overallSec = Math.max(0.5, (ts - startedAt) / 1000);
      const overall = Math.max(0, bytesDone - baseBytes) / overallSec;
      const first = samples[0], dt = (ts - first.t) / 1000, db = bytesDone - first.b;
      const win = dt >= 2 && db > 0 ? db / dt : null;
      const speedBps = win && overallSec >= 5 ? 0.65 * win + 0.35 * overall : (overallSec >= 2 ? overall : 0);
      if (!(speedBps > 0) || total <= bytesDone) return { speedBps, remainingSec: total <= bytesDone ? 0 : null, estimatedEndAt: total <= bytesDone ? ts : null };
      const raw = (total - bytesDone) / speedBps;
      if (smoothed === null) smoothed = raw;
      else {
        const d = Math.max(0, (ts - lastAt) / 1000), predicted = Math.max(0, smoothed - d);
        smoothed = predicted + clamp(d / 20, 0.1, 0.5) * (raw - predicted);
      }
      lastAt = ts;
      return { speedBps, remainingSec: Math.round(smoothed), estimatedEndAt: Math.round(ts + smoothed * 1000) };
    }
  };
}

export function formatEtaShort(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  if (m > 0) return `${m}m`;
  return `${s}s`;
}

export function formatClockTime(epochMs) {
  const d = new Date(epochMs), p = n => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function readCalibration(filePath, key) {
  try {
    const data = JSON.parse(readFileSync(filePath, 'utf8'));
    const entry = data?.[key];
    return entry && pos(entry.encodeRate) ? entry : null;
  } catch { return null; }
}

export function writeCalibration(filePath, key, cal) {
  if (!cal) return;
  try {
    let data = {};
    try { data = JSON.parse(readFileSync(filePath, 'utf8')) || {}; } catch {}
    data[key] = cal;
    mkdirSync(dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(data));
    renameSync(tmp, filePath);
  } catch {}
}

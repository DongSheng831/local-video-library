import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync, statfsSync, statSync } from 'node:fs';
import { constants as osConstants, setPriority } from 'node:os';
import { extname, join } from 'node:path';
import { buildEncoderArgs, buildVerifyRuns, decide, detectBestEncoder, durationMatches, ffprobeJson, isAlreadyEfficient, summarize } from '../scripts/lib/transcode.mjs';
import { computeVideoWork, createBatchEtaEstimator, readCalibration, writeCalibration } from '../scripts/lib/transcode-eta.mjs';
import { pickMediaBinary } from './ffmpeg-bin.mjs';
import { hashFile } from './media.mjs';

function isMp4File(name) {
  return ['.mp4', '.m4v'].includes(extname(name || '').toLowerCase());
}

function isEligibleVideo(info, bpp, targetMinBpp) {
  return !isAlreadyEfficient(info.codec)
    && Boolean(info.duration && info.width && info.height)
    && info.videoStreams === 1 && !info.extraStreams
    && !info.rotation && !info.specialColor
    && ['yuv420p', 'yuvj420p'].includes(info.pixFmt)
    && info.format.includes('mov')
    && bpp >= targetMinBpp;
}

function formatMB(bytes) {
  return (bytes / (1024 * 1024)).toFixed(1);
}

function calcBpp(info, fileSize) {
  if (!info.duration || !info.width || !info.height) return 0;
  return (fileSize * 8 / info.duration) / (info.width * info.height * 30);
}

function startKeepAwake() {
  if (process.platform !== 'win32') return () => {};
  try {
    const psScript = [
      "Add-Type -MemberDefinition '[DllImport(\"kernel32.dll\")]public static extern uint SetThreadExecutionState(uint esFlags);' -Name Pwr -Namespace Win32;",
      '[Win32.Pwr]::SetThreadExecutionState(2147483649) | Out-Null;',
      '[void][Console]::In.ReadLine();'
    ].join(' ');
    const child = spawn('powershell.exe', ['-NoProfile', '-Command', psScript], {
      stdio: ['pipe', 'ignore', 'ignore'],
      windowsHide: true
    });
    child.on('error', () => {});
    return () => {
      try { child.stdin?.end(); } catch {}
      try { child.kill(); } catch {}
    };
  } catch {
    return () => {};
  }
}

function defaultFfmpegRunner(binary, args, { onSpawn, onProgress } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(binary, args, { windowsHide: true, stdio: ['ignore', onProgress ? 'pipe' : 'ignore', 'pipe'] });
    try { if (child.pid) setPriority(child.pid, osConstants.priority.PRIORITY_LOW); } catch {}
    onSpawn?.(child);
    let stderr = '';
    child.stderr?.on('data', chunk => {
      stderr += chunk.toString('utf8');
      if (stderr.length > 4000) stderr = stderr.slice(-4000);
    });
    if (onProgress && child.stdout) {
      let buf = '', seconds = 0, lastEmit = 0;
      const emit = (force = false) => {
        const now = Date.now();
        if (!force && now - lastEmit < 300) return;
        lastEmit = now;
        onProgress(seconds);
      };
      child.stdout.on('data', chunk => {
        buf += chunk.toString('utf8');
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() ?? '';
        for (const line of lines) {
          const eq = line.indexOf('=');
          if (eq < 0) continue;
          const key = line.slice(0, eq).trim(), val = line.slice(eq + 1).trim();
          if (key === 'out_time_us' || key === 'out_time_ms') {
            const us = Number(val);
            if (Number.isFinite(us) && us >= 0) seconds = us / 1e6;
          } else if (key === 'progress') {
            emit(val === 'end');
          }
        }
      });
    }
    const timer = setTimeout(() => child.kill(), 6 * 60 * 60 * 1000);
    timer.unref?.();
    child.once('error', err => { clearTimeout(timer); rejectPromise(err); });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolvePromise();
      else rejectPromise(new Error(`ffmpeg exit=${code}, signal=${signal}${stderr ? `: ${stderr.slice(-400)}` : ''}`));
    });
  });
}

/**
 * Creates a single-worker background queue that compresses newly uploaded and full-library videos safely while Yingku stays online.
 */
export function createAutoCompressor(store, options = {}) {
  const minBytes = options.minBytes ?? 20 * 1024 * 1024;
  const minBpp = options.minBpp ?? 0.12;
  const minSavingRatio = options.minSavingRatio ?? 0.15;
  const crf = options.crf ?? 27;
  const preset = options.preset ?? 'superfast';
  const encoder = options.encoder ?? 'auto';
  const verifyMode = options.verifyMode ?? 'fast';
  const minFreeBytes = options.minFreeBytes ?? 2 * 1024 * 1024 * 1024;
  const busyRetryMs = options.busyRetryMs ?? 15000;
  const maxBusyRetries = options.maxBusyRetries ?? 20;
  const playbackYieldMs = options.playbackYieldMs ?? 15000;
  const keepAwakeEnabled = options.keepAwake ?? (typeof options.transcode !== 'function');
  const ffmpeg = options.ffmpeg ?? pickMediaBinary('ffmpeg');
  const ffprobe = options.ffprobe ?? pickMediaBinary('ffprobe');
  const workDir = join(store.root, 'temp', 'auto-compress');

  const probeFn = options.probe ?? (file => ffprobeJson(ffprobe, file));
  const renameFn = options.renameFile ?? renameSync;

  const queue = [];
  const cancelledIds = new Set();
  const retryWaiters = new Map();
  let activeId = null;
  let activeTitle = null;
  let activePercent = 0;
  let activeChild = null;
  let activeTask = null;
  let closing = false;
  let completed = 0;
  let skipped = 0;
  let savedBytes = 0;
  let scanning = false;
  let scanDone = 0;
  let scanTotal = 0;
  let scanToken = 0;
  let stopKeepAwakeFn = null;
  let playbackYieldUntil = 0;
  let yieldTimer = null;
  let activeStage = null;
  let resolvedEncoder = encoder === 'auto' ? null : encoder;
  const persistEta = options.persistEta ?? (typeof options.transcode !== 'function');
  const calFile = join(store.root, 'temp', 'auto-compress-eta.json');
  const calKey = `${encoder}:${preset}:${crf}`;
  const etaEstimator = createBatchEtaEstimator({ initialCalibration: persistEta ? readCalibration(calFile, calKey) : null });

  async function resolveActiveEncoder() {
    if (resolvedEncoder) return resolvedEncoder;
    const detected = await detectBestEncoder(ffmpeg);
    resolvedEncoder = detected.encoder;
    return resolvedEncoder;
  }

  function queuedWork(info, size) {
    return computeVideoWork({ duration: info?.duration, width: info?.width, height: info?.height, fps: info?.fps, bpp: info?.bpp, size });
  }

  function ensureKeepAwake() {
    if (!keepAwakeEnabled || stopKeepAwakeFn) return;
    stopKeepAwakeFn = startKeepAwake();
  }

  function releaseKeepAwake() {
    if (!stopKeepAwakeFn) return;
    const stop = stopKeepAwakeFn;
    stopKeepAwakeFn = null;
    stop();
  }

  function isCancelled(id) {
    return closing || cancelledIds.has(id);
  }

  function clearWaiter(id) {
    const waiter = retryWaiters.get(id);
    if (waiter) {
      retryWaiters.delete(id);
      waiter.cancel();
    }
  }

  function sleepCancellable(id, ms) {
    return new Promise(resolvePromise => {
      if (isCancelled(id)) { resolvePromise(false); return; }
      const timer = setTimeout(() => {
        retryWaiters.delete(id);
        resolvePromise(!isCancelled(id));
      }, ms);
      timer.unref?.();
      retryWaiters.set(id, {
        cancel() {
          clearTimeout(timer);
          resolvePromise(false);
        }
      });
    });
  }

  async function encodeDefault(source, output, id, info) {
    let usedEncoder = await resolveActiveEncoder();
    const makeArgs = enc => {
      const args = [
        '-v', 'error', '-nostdin', '-xerror', '-noautorotate', '-threads', '0', '-i', source,
        '-map', '0:v:0', '-map', '0:a?', '-map_metadata', '0', '-map_chapters', '0'
      ];
      if (info?.pixFmt === 'yuvj420p') {
        args.push('-vf', 'scale=in_range=full:out_range=limited', '-color_range', 'tv');
      }
      args.push(...buildEncoderArgs(enc, crf, preset), '-movflags', '+faststart');
      args.push('-c:a', 'copy', '-progress', 'pipe:1', '-nostats', '-f', 'mp4', output);
      return args;
    };
    const runnerOpts = {
      onSpawn: child => { activeChild = child; },
      onProgress: seconds => {
        if (info?.duration > 0) {
          activePercent = Math.min(99, Math.max(0, Math.round((seconds / info.duration) * 100)));
        }
        etaEstimator.updateEncodeProgress(seconds, info?.duration || 0);
      }
    };
    try {
      await defaultFfmpegRunner(ffmpeg, makeArgs(usedEncoder), runnerOpts);
    } catch (error) {
      if (isCancelled(id) || encoder !== 'auto' || usedEncoder === 'libx265') throw error;
      rmSync(output, { force: true });
      usedEncoder = 'libx265';
      resolvedEncoder = 'libx265';
      await defaultFfmpegRunner(ffmpeg, makeArgs(usedEncoder), runnerOpts);
    }
    activeChild = null;
    if (isCancelled(id)) return;
    activePercent = 99;
    activeStage = 'verify';
    etaEstimator.startVerify();
    for (const verifyArgs of buildVerifyRuns(output, info?.duration || 0, verifyMode)) {
      if (isCancelled(id)) return;
      await defaultFfmpegRunner(ffmpeg, verifyArgs, { onSpawn: child => { activeChild = child; } });
    }
    activeChild = null;
  }

  const transcodeFn = options.transcode ?? (({ source, output, id, info }) => encodeDefault(source, output, id, info));

  function computeExactBpp(rawInfo, fileSize) {
    const streams = rawInfo.streams || [];
    const video = streams.find(s => s.codec_type === 'video');
    const summary = summarize(rawInfo);
    if (!summary.duration || !summary.width || !summary.height) return { summary, bpp: 0, fps: 0 };
    let fps = 0;
    const rawFps = video?.avg_frame_rate || video?.r_frame_rate || '';
    if (rawFps.includes('/')) {
      const [n, d] = rawFps.split('/').map(Number);
      if (d) fps = n / d;
    } else {
      fps = Number(rawFps) || 0;
    }
    if (fps <= 0) return { summary, bpp: calcBpp(summary, fileSize), fps: 0 };
    const totalBitrate = (fileSize * 8) / summary.duration;
    const audioBitrate = streams.filter(s => s.codec_type === 'audio').reduce((s, a) => s + (Number(a.bit_rate) || 0), 0);
    const videoBitrate = Math.max(0, totalBitrate - audioBitrate);
    return { summary, bpp: videoBitrate / (summary.width * summary.height * fps), fps };
  }

  async function replaceWithRetry(id, tempOutput, source) {
    for (let attempt = 0; attempt <= maxBusyRetries; attempt++) {
      if (isCancelled(id)) return false;
      try {
        const current = store.getVideo(id);
        if (current.state !== 'ready') return false;
      } catch {
        return false;
      }
      try {
        renameFn(tempOutput, source);
        return true;
      } catch (error) {
        if (!['EBUSY', 'EPERM', 'EACCES'].includes(error.code) || attempt === maxBusyRetries) throw error;
        const ok = await sleepCancellable(id, busyRetryMs);
        if (!ok) return false;
      }
    }
    return false;
  }

  async function processOne(job) {
    const { id, minBpp: jobMinBpp = minBpp, minBytes: jobMinBytes = minBytes, fromLibrary = false } = job;
    let tempOutput = null;
    let etaStarted = false, etaMeasured = false;
    try {
      if (isCancelled(id)) return;
      let row;
      try { row = store.getVideo(id); } catch { return; }
      if (!row || row.state !== 'ready' || row.missing) return;
      if (!isMp4File(row.originalName)) return;
      if (row.size < jobMinBytes) return;
      if (store.isCompressed(id, row.contentHash)) return;
      if (fromLibrary && store.isCompressionSkipped?.(id, row.contentHash)) return;

      const source = store.videoPath(id);
      if (!existsSync(source)) return;
      const beforeSize = statSync(source).size;
      const beforeMtimeMs = statSync(source).mtimeMs;
      if (beforeSize < jobMinBytes) return;

      const rawBefore = await probeFn(source);
      if (isCancelled(id)) return;
      const { summary: beforeInfo, bpp, fps: beforeFps } = computeExactBpp(rawBefore, beforeSize);
      if (!isEligibleVideo(beforeInfo, bpp, jobMinBpp)) return;

      const beforeHash = row.contentHash || await hashFile(source);
      if (isCancelled(id)) return;

      let freeBytes = null;
      try {
        const st = statfsSync(store.root);
        freeBytes = Number(st.bavail) * Number(st.bsize);
      } catch {}
      const requiredBytes = Math.max(minFreeBytes, Math.ceil(beforeSize * 1.1));
      if (freeBytes !== null && freeBytes < requiredBytes) {
        console.error(`[自动瘦身] 跳过视频 ${id}：所在磁盘剩余空间不足（剩余 ${formatMB(freeBytes)} MB，需至少 ${formatMB(requiredBytes)} MB）`);
        return;
      }

      activeTitle = row.title;
      activePercent = 0;

      mkdirSync(workDir, { recursive: true });
      tempOutput = join(workDir, `${id}.${randomUUID()}.mp4`);
      activeStage = 'encode';
      etaEstimator.startItem(id, { duration: beforeInfo.duration, width: beforeInfo.width, height: beforeInfo.height, fps: beforeFps, bpp, size: beforeSize });
      etaStarted = true;
      await transcodeFn({ source, output: tempOutput, id, info: beforeInfo, crf, preset, encoder });
      if (isCancelled(id) || !existsSync(tempOutput)) return;
      etaMeasured = true;

      const rawAfter = await probeFn(tempOutput);
      const afterInfo = summarize(rawAfter);
      if (!durationMatches(beforeInfo.duration, afterInfo.duration)) return;
      if (beforeInfo.width !== afterInfo.width || beforeInfo.height !== afterInfo.height) return;
      if (beforeInfo.audioStreams !== afterInfo.audioStreams || JSON.stringify(beforeInfo.audioChannels) !== JSON.stringify(afterInfo.audioChannels)) return;

      const afterSize = statSync(tempOutput).size;
      const verdict = decide({ before: { size: beforeSize }, after: { size: afterSize }, minSavingRatio });
      if (!verdict.keep) {
        skipped++;
        store.markCompressionSkipped?.(id, beforeHash, verdict.reason);
        return;
      }

      const afterHash = await hashFile(tempOutput);
      if (isCancelled(id)) return;

      let latest;
      try { latest = store.getVideo(id); } catch { return; }
      if (!latest || latest.state !== 'ready') return;
      const curStat = statSync(source);
      const unchanged = curStat.size === beforeSize && curStat.mtimeMs === beforeMtimeMs && latest.contentHash === beforeHash;
      if (!unchanged && (await hashFile(source)) !== beforeHash) return;

      const renamed = await replaceWithRetry(id, tempOutput, source);
      if (!renamed) return;
      tempOutput = null;

      const mtimeMs = statSync(source).mtimeMs;
      const applied = store.applyCompressedVideo(id, {
        beforeHash,
        afterHash,
        size: afterSize,
        mtimeMs,
        width: afterInfo.width,
        height: afterInfo.height,
        originalSize: beforeSize
      });
      if (applied.ok) {
        completed++;
        savedBytes += verdict.saved;
        const pct = Math.round(verdict.ratio * 100);
        console.log(`[自动瘦身] 已压缩「${row.title}」：${formatMB(beforeSize)} MB → ${formatMB(afterSize)} MB（省 ${pct}%）`);
      }
    } catch (error) {
      if (!isCancelled(id)) {
        console.error(`[自动瘦身] 跳过视频 ${id}（原件保留）：${error.message}`);
      }
    } finally {
      activeChild = null;
      activeTitle = null;
      activePercent = 0;
      activeStage = null;
      if (etaStarted) {
        etaEstimator.finishItem({ id, skipped: !etaMeasured });
        if (etaMeasured && persistEta) writeCalibration(calFile, calKey, etaEstimator.exportCalibration());
      } else {
        etaEstimator.removeItem(id);
      }
      if (tempOutput) rmSync(tempOutput, { force: true });
      cancelledIds.delete(id);
    }
  }

  function clearYieldTimer() {
    if (yieldTimer) {
      clearTimeout(yieldTimer);
      yieldTimer = null;
    }
  }

  function pump() {
    if (closing || activeTask) return;
    if (!queue.length) {
      clearYieldTimer();
      if (!scanning) releaseKeepAwake();
      return;
    }
    const waitMs = playbackYieldUntil - Date.now();
    if (waitMs > 0) {
      clearYieldTimer();
      yieldTimer = setTimeout(() => {
        yieldTimer = null;
        if (!closing) pump();
      }, waitMs);
      yieldTimer.unref?.();
      return;
    }
    clearYieldTimer();
    const job = queue.shift();
    activeId = job.id;
    ensureKeepAwake();
    activeTask = processOne(job).finally(() => {
      activeId = null;
      activeTask = null;
      if (!closing) pump();
    });
  }

  async function waitActiveTask(timeoutMs = 5000) {
    if (!activeTask) return;
    let timer;
    await Promise.race([
      activeTask.catch(() => {}),
      new Promise(r => {
        timer = setTimeout(r, timeoutMs);
        timer.unref?.();
      })
    ]).finally(() => clearTimeout(timer));
  }

  function status() {
    const busy = Boolean(activeId) || queue.length > 0;
    const est = busy ? etaEstimator.estimate() : null;
    return {
      enabled: true,
      encoder: resolvedEncoder || encoder,
      scanning,
      scanDone,
      scanTotal,
      activeId,
      activeTitle,
      activePercent,
      activeStage: busy ? activeStage : null,
      etaSeconds: est?.remainingSec ?? null,
      activeEtaSeconds: est?.activeRemainingSec ?? null,
      estimatedEndAt: est?.estimatedEndAt ?? null,
      queued: queue.length,
      completed,
      skipped,
      savedBytes
    };
  }

  function startLibrary({ minBpp: scanMinBpp = 0.05, minBytes: scanMinBytes = minBytes } = {}) {
    if (closing) return status();
    if (scanning || activeId || queue.length > 0) return status();

    const rows = (store.listCompressionCandidates?.(scanMinBytes) || [])
      .filter(r => isMp4File(r.originalName) && existsSync(store.videoPath(r.id)));
    if (!rows.length) return status();

    scanning = true;
    scanDone = 0;
    scanTotal = rows.length;
    const myToken = ++scanToken;
    ensureKeepAwake();

    (async () => {
      let cursor = 0;
      const matched = [];
      const workerCount = Math.min(6, rows.length);
      const runWorker = async () => {
        while (!closing && myToken === scanToken) {
          const idx = cursor++;
          if (idx >= rows.length) break;
          const row = rows[idx];
          try {
            const source = store.videoPath(row.id);
            const sz = statSync(source).size;
            if (sz >= scanMinBytes) {
              const rawBefore = await probeFn(source);
              if (closing || myToken !== scanToken) break;
              const { summary: beforeInfo, bpp, fps } = computeExactBpp(rawBefore, sz);
              if (isEligibleVideo(beforeInfo, bpp, scanMinBpp)) {
                matched.push({ id: row.id, bpp, size: sz, work: queuedWork({ ...beforeInfo, fps, bpp }, sz) });
              }
            }
          } catch {}
          if (closing || myToken !== scanToken) break;
          scanDone++;
        }
      };

      try {
        await Promise.all(Array.from({ length: workerCount }, runWorker));
      } finally {
        if (myToken === scanToken) {
          scanning = false;
          if (!closing) {
            matched.sort((a, b) => b.bpp - a.bpp || b.size - a.size);
            for (const m of matched) {
              if (!cancelledIds.has(m.id) && activeId !== m.id && !queue.some(q => q.id === m.id)) {
                queue.push({ id: m.id, minBpp: scanMinBpp, minBytes: scanMinBytes, fromLibrary: true, work: m.work });
              }
            }
            etaEstimator.setQueue(queue);
            pump();
          } else if (!activeTask && !queue.length) {
            releaseKeepAwake();
          }
        }
      }
    })();

    return status();
  }

  async function stopAll() {
    scanToken++;
    scanning = false;
    scanDone = 0;
    scanTotal = 0;
    clearYieldTimer();
    playbackYieldUntil = 0;
    queue.length = 0;
    etaEstimator.setQueue([]);
    for (const waiter of retryWaiters.values()) waiter.cancel();
    retryWaiters.clear();
    if (activeId) cancelledIds.add(activeId);
    try { activeChild?.kill(); } catch {}
    await waitActiveTask();
    activeTitle = null;
    activePercent = 0;
    releaseKeepAwake();
    rmSync(workDir, { recursive: true, force: true });
  }

  return {
    enqueue(id) {
      if (closing || !id) return false;
      cancelledIds.delete(id);
      if (activeId === id || queue.some(q => q.id === id)) return false;
      let work;
      try {
        const v = store.getVideo(id);
        work = queuedWork({ duration: v.duration, width: v.width, height: v.height }, v.size);
      } catch {}
      queue.push({ id, minBpp, minBytes, fromLibrary: false, work });
      etaEstimator.addItem({ id, work });
      pump();
      return true;
    },
    notePlaybackActivity(holdMs = playbackYieldMs) {
      if (closing || !Number.isFinite(holdMs) || holdMs <= 0) return;
      playbackYieldUntil = Math.max(playbackYieldUntil, Date.now() + holdMs);
    },
    startLibrary,
    stopAll,
    async cancel(id) {
      if (!id) return;
      cancelledIds.add(id);
      const idx = queue.findIndex(q => q.id === id);
      if (idx >= 0) queue.splice(idx, 1);
      etaEstimator.removeItem(id);
      clearWaiter(id);
      if (activeId === id) {
        try { activeChild?.kill(); } catch {}
        await waitActiveTask();
      }
    },
    status,
    async close() {
      closing = true;
      await stopAll();
    }
  };
}

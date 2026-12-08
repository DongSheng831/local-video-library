// 本模块只生成候选；真实替换必须由离线维护入口完成。
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, openSync, closeSync, readFileSync, linkSync, rmSync, statSync } from 'node:fs';
import { join, resolve, dirname, extname } from 'node:path';
import { cpus } from 'node:os';
import { promisify } from 'node:util';
import { requireId } from '../../src/errors.mjs';
import { human, makeAbortError, noLinks, pickBinary } from './common.mjs';

export { human };
export const VALID_ENCODERS = ['auto', 'libx264', 'libx265', 'hevc_nvenc', 'hevc_qsv', 'hevc_amf', 'h264_nvenc', 'h264_qsv', 'h264_amf'];
export const VALID_VERIFY_MODES = ['full', 'fast'];
export const VALID_PRESETS = ['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow', 'slower', 'veryslow'];

const run = promisify(execFile);

// 按编码器生成 ffmpeg 视频编码参数；硬件编码器统一输出 hvc1 标签，保证浏览器可播放。
export function buildEncoderArgs(resolvedEncoder, crf, preset, { cpuThreads } = {}) {
  if (resolvedEncoder === 'hevc_nvenc' || resolvedEncoder === 'h264_nvenc') {
    const nvPreset = ['ultrafast', 'superfast'].includes(preset) ? 'p2' : ['veryfast', 'faster'].includes(preset) ? 'p4' : ['fast', 'medium'].includes(preset) ? 'p5' : 'p6';
    return ['-c:v', resolvedEncoder, '-preset', nvPreset, '-rc', 'vbr', '-cq', String(crf), '-b:v', '0', '-pix_fmt', 'yuv420p',
      ...(resolvedEncoder === 'hevc_nvenc' ? ['-tag:v', 'hvc1'] : [])];
  }
  if (resolvedEncoder === 'hevc_qsv' || resolvedEncoder === 'h264_qsv') {
    const qsvPreset = ['ultrafast', 'superfast'].includes(preset) ? 'veryfast' : preset;
    return ['-c:v', resolvedEncoder, '-preset', qsvPreset, '-global_quality', String(Math.max(1, Math.round(crf))), '-pix_fmt', 'nv12',
      ...(resolvedEncoder === 'hevc_qsv' ? ['-tag:v', 'hvc1'] : [])];
  }
  if (resolvedEncoder === 'hevc_amf' || resolvedEncoder === 'h264_amf') {
    const amfQuality = ['ultrafast', 'superfast', 'veryfast', 'faster'].includes(preset) ? 'speed' : ['fast', 'medium'].includes(preset) ? 'balanced' : 'quality';
    return ['-c:v', resolvedEncoder, '-quality', amfQuality, '-rc', 'cqp', '-qp_i', String(Math.round(crf)), '-qp_p', String(Math.round(crf)), '-pix_fmt', 'yuv420p',
      ...(resolvedEncoder === 'hevc_amf' ? ['-tag:v', 'hvc1'] : [])];
  }
  if (resolvedEncoder === 'libx265') {
    const threads = Math.max(2, Number(cpuThreads) || cpus().length || 4);
    const frameThreads = Math.min(4, Math.max(2, Math.floor(threads / 3)));
    return ['-c:v', 'libx265', '-crf', String(crf), '-pix_fmt', 'yuv420p', '-preset', preset, '-tag:v', 'hvc1',
      '-x265-params', `pools=${threads}:frame-threads=${frameThreads}:wpp=1:pmode=0`];
  }
  return ['-c:v', 'libx264', '-crf', String(crf), '-pix_fmt', 'yuv420p', '-preset', preset];
}

// 解码校验命令：full 为整片多线程解码；fast 对超过 30 秒的视频只抽检开头/中段/结尾。
export function buildVerifyRuns(file, duration, verifyMode = 'full') {
  const base = ['-v', 'error', '-nostdin', '-xerror', '-threads', '0'];
  const tail = ['-map', '0:v', '-map', '0:a?', '-f', 'null', '-'];
  if (verifyMode !== 'fast' || !(Number.isFinite(duration) && duration > 30)) return [[...base, '-i', file, ...tail]];
  return [
    [...base, '-i', file, '-t', '5', ...tail],
    [...base, '-ss', (duration * 0.5).toFixed(2), '-i', file, '-t', '5', ...tail],
    [...base, '-ss', Math.max(0, duration - 5).toFixed(2), '-i', file, ...tail]
  ];
}

const encoderCache = new Map();
// 自动探测可用的 HEVC 硬件编码器（N 卡 → Intel 核显 → A 卡），都不可用则退回多核 libx265。
export async function detectBestEncoder(ffmpegBin = '') {
  const bin = pickBinary('ffmpeg', ffmpegBin);
  if (encoderCache.has(bin)) return encoderCache.get(bin);
  const promise = (async () => {
    const candidates = [['hevc_nvenc', 'NVIDIA 显卡硬件加速 (hevc_nvenc)'], ['hevc_qsv', 'Intel 核显硬件加速 (hevc_qsv)'], ['hevc_amf', 'AMD 显卡硬件加速 (hevc_amf)']];
    for (const [enc, label] of candidates) {
      try {
        await run(bin, ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'testsrc2=size=256x144:rate=10:duration=0.2',
          ...buildEncoderArgs(enc, 28, 'veryfast'), '-f', 'null', '-'], { timeout: 4000, windowsHide: true });
        return { encoder: enc, hardware: true, label };
      } catch {}
    }
    return { encoder: 'libx265', hardware: false, label: 'CPU 多核加速 (libx265)' };
  })();
  encoderCache.set(bin, promise);
  return promise;
}

export async function ffprobeJson(ffprobe, path, execOptions = {}) {
  const { stdout } = await run(ffprobe, ['-v','error','-print_format','json','-show_format','-show_streams',path],
    { maxBuffer: 16 * 1024 * 1024, timeout: 60000, ...execOptions, windowsHide: true });
  return JSON.parse(stdout);
}
export function summarize(info) {
  const streams = info.streams || [], videos = streams.filter(s => s.codec_type === 'video');
  const video = videos[0], audio = streams.filter(s => s.codec_type === 'audio');
  let fps = 0;
  const rawFps = String(video?.avg_frame_rate || video?.r_frame_rate || '');
  if (rawFps.includes('/')) { const [n, d] = rawFps.split('/').map(Number); if (d) fps = n / d; }
  else fps = Number(rawFps) || 0;
  return { codec: video?.codec_name || null, width: Number(video?.width) || 0, height: Number(video?.height) || 0, fps: Number.isFinite(fps) ? fps : 0,
    duration: Number(info.format?.duration) || Number(video?.duration) || 0,
    audioStreams: audio.length, audioChannels: audio.map(s => Number(s.channels) || 0),
    audioCodec: audio[0]?.codec_name || null, size: Number(info.format?.size) || 0,
    videoStreams: videos.length, extraStreams: streams.filter(s => !['video','audio'].includes(s.codec_type)).length,
    format: info.format?.format_name || '', pixFmt: video?.pix_fmt,
    specialColor: ['smpte2084','arib-std-b67'].includes(video?.color_transfer) || video?.color_primaries === 'bt2020',
    rotation: Number(video?.tags?.rotate || video?.side_data_list?.find(s => s.rotation !== undefined)?.rotation || 0) };
}
export function isAlreadyEfficient(codec) { return ['hevc','h265','av1','vp9'].includes(String(codec || '').toLowerCase()); }
export function getSkipReason(info, ext = null) {
  if (isAlreadyEfficient(info.codec)) return { fatal: false, reason: `已是 ${info.codec}` };
  if (!info.duration || !info.width || !info.height) return { fatal: true, reason: '源文件没有可用的视频或时长' };
  if (info.videoStreams !== 1 || info.extraStreams) return { fatal: false, reason: '多视频流、字幕或数据流需人工处理' };
  if (info.rotation || info.specialColor || !['yuv420p','yuvj420p'].includes(info.pixFmt)) {
    return { fatal: false, reason: '旋转元数据、HDR或特殊像素格式需人工处理' };
  }
  if ((ext !== null && !['.mp4','.m4v'].includes(ext)) || !info.format.includes('mov')) {
    return { fatal: false, reason: '当前仅支持普通 MP4/M4V 容器' };
  }
  return null;
}
export function decide({ before, after, minSavingRatio }) {
  const saved = before.size - after.size, ratio = before.size > 0 ? saved / before.size : 0;
  return { keep: saved > 0 && ratio >= minSavingRatio, saved, ratio,
    reason: saved <= 0 ? '转码没有变小' : ratio < minSavingRatio ? '节省比例低于阈值' : '通过' };
}
export function durationMatches(a, b) { return Number.isFinite(a) && Number.isFinite(b) && a > 0 && b > 0 && Math.abs(a - b) <= 0.5; }
async function runLogged(binary, args, logFile, onProgress = null, signal = null) {
  if (signal?.aborted) throw makeAbortError();
  const fd = openSync(logFile, 'w');
  try {
    await new Promise((yes, no) => {
      const child = spawn(binary, args, { windowsHide: true, stdio: ['ignore', onProgress ? 'pipe' : 'ignore', fd] });
      const timer = setTimeout(() => child.kill(), 6 * 60 * 60 * 1000);
      timer.unref?.();
      let aborted = false;
      const onAbort = () => {
        aborted = true;
        try { child.kill(); } catch {}
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      if (onProgress && child.stdout) {
        let buf = '', seconds = 0, speed = '', lastEmit = 0;
        const emit = (force = false) => {
          const now = Date.now();
          if (!force && now - lastEmit < 250) return;
          lastEmit = now;
          onProgress({ seconds, speed });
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
            } else if (key === 'speed') {
              speed = val === 'N/A' ? '' : val;
            } else if (key === 'progress') {
              emit(val === 'end');
            }
          }
        });
      }
      child.once('error', e => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        no(aborted || signal?.aborted ? makeAbortError() : e);
      });
      child.once('close', (code, signalName) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (aborted || signal?.aborted) no(makeAbortError());
        else if (code === 0) yes();
        else no(new Error(`ffmpeg exit=${code}, signal=${signalName}`));
      });
    });
  } finally { closeSync(fd); }
}
export async function transcodeOne(options) {
  const { id, videosDir, ffmpeg = '', ffprobe = '', crf = 28, preset = 'veryfast',
    minSavingRatio = 0.15, outputPath, allowOversize = false, encoder = 'libx265', originalName, onProgress = null, signal = null, verifyMode = 'full' } = options;
  const ffmpegBin = pickBinary('ffmpeg', ffmpeg);
  const ffprobeBin = pickBinary('ffprobe', ffprobe);
  let workDir, beforeInfo, beforeSize;
  try {
    requireId(id);
    if (signal?.aborted) return { id, status: 'aborted', reason: '用户主动安全停止', beforeSize, beforeInfo };
    if (!outputPath) throw new Error('必须指定库外 outputPath；真实替换只能通过批量维护入口');
    if (!VALID_ENCODERS.includes(encoder)) throw new Error('不支持的编码器');
    if (!VALID_VERIFY_MODES.includes(verifyMode)) throw new Error('verify-mode 无效');
    if (!Number.isFinite(crf) || crf < 0 || crf > 51 || !Number.isFinite(minSavingRatio) || minSavingRatio < 0 || minSavingRatio >= 1) throw new Error('CRF 或收益阈值无效');
    if (!VALID_PRESETS.includes(preset)) throw new Error('preset 无效');
    if (options.maxWidth || options.maxHeight || options.maxRateKbps || options.verify === false || options.keepAudioChannels === false) throw new Error('安全模式不支持缩放、改声道或关闭校验');
    const source = join(resolve(videosDir), id), destination = resolve(outputPath);
    noLinks(source); noLinks(destination);
    if (destination === source || dirname(destination) === resolve(videosDir) || existsSync(destination)) throw new Error('产物必须位于视频目录外，且不能覆盖已有文件');
    if (!existsSync(source)) return { id, status: 'skipped', reason: '文件不存在' };
    beforeSize = statSync(source).size; beforeInfo = summarize(await ffprobeJson(ffprobeBin, source));
    if (signal?.aborted) return { id, status: 'aborted', reason: '用户主动安全停止', beforeSize, beforeInfo };
    const ext = extname(originalName || destination).toLowerCase();
    const skip = getSkipReason(beforeInfo, ext);
    if (skip) {
      if (skip.fatal) throw new Error(skip.reason);
      return { id, status: 'skipped', reason: skip.reason, beforeSize, beforeInfo };
    }
    mkdirSync(dirname(destination), { recursive: true }); workDir = mkdtempSync(join(dirname(destination), '.transcode-'));
    const temp = join(workDir, 'output.mp4'), log = join(workDir, 'ffmpeg.log');
    let usedEncoder = encoder === 'auto' ? (await detectBestEncoder(ffmpegBin)).encoder : encoder;
    const makeArgs = enc => {
      const args = ['-v','error','-nostdin','-xerror','-noautorotate','-threads','0','-i',source,'-map','0:v:0','-map','0:a?',
        '-map_metadata','0','-map_chapters','0'];
      if (beforeInfo.pixFmt === 'yuvj420p') args.push('-vf','scale=in_range=full:out_range=limited','-color_range','tv');
      args.push(...buildEncoderArgs(enc, crf, preset),'-movflags','+faststart');
      // 音频直接复制，保留全部音轨及声道，不再次有损压缩。
      args.push('-c:a','copy');
      if (onProgress) args.push('-progress','pipe:1','-nostats');
      args.push('-f','mp4',temp);
      return args;
    };
    const started = Date.now();
    onProgress?.({ stage: 'encode', id, doneSec: 0, totalSec: beforeInfo.duration, speed: '', width: beforeInfo.width, height: beforeInfo.height, fps: beforeInfo.fps });
    const progressCb = onProgress
      ? ({ seconds, speed }) => onProgress({ stage: 'encode', id, doneSec: seconds, totalSec: beforeInfo.duration, speed, width: beforeInfo.width, height: beforeInfo.height, fps: beforeInfo.fps })
      : null;
    try {
      try { await runLogged(ffmpegBin, makeArgs(usedEncoder), log, progressCb, signal); }
      catch (error) {
        if (error?.code === 'ABORT_ERR' || signal?.aborted) throw error;
        // 自动模式下硬件编码失败时，清掉半成品并退回 CPU 多核软编重试一次。
        if (encoder === 'auto' && usedEncoder !== 'libx265') {
          rmSync(temp, { force: true });
          usedEncoder = 'libx265';
          await runLogged(ffmpegBin, makeArgs(usedEncoder), log, progressCb, signal);
        } else throw error;
      }
    }
    catch (error) {
      if (error?.code === 'ABORT_ERR' || signal?.aborted) return { id, status: 'aborted', reason: '用户主动安全停止', beforeSize, beforeInfo };
      throw new Error(`${error.message}: ${readFileSync(log, 'utf8').slice(-1600)}`);
    }
    const encodeMs = Date.now() - started;
    if (signal?.aborted) return { id, status: 'aborted', reason: '用户主动安全停止', beforeSize, beforeInfo };
    const afterInfo = summarize(await ffprobeJson(ffprobeBin, temp));
    if (!durationMatches(beforeInfo.duration, afterInfo.duration)) throw new Error('产物时长差异超过 0.5 秒');
    if (beforeInfo.width !== afterInfo.width || beforeInfo.height !== afterInfo.height) throw new Error('产物分辨率变化');
    if (beforeInfo.audioStreams !== afterInfo.audioStreams || JSON.stringify(beforeInfo.audioChannels) !== JSON.stringify(afterInfo.audioChannels)) throw new Error('音轨数量或声道变化');
    if (signal?.aborted) return { id, status: 'aborted', reason: '用户主动安全停止', beforeSize, beforeInfo };
    onProgress?.({ stage: 'verify', id, doneSec: beforeInfo.duration, totalSec: beforeInfo.duration, speed: '', width: beforeInfo.width, height: beforeInfo.height, fps: beforeInfo.fps });
    const verifyStarted = Date.now();
    for (const verifyArgs of buildVerifyRuns(temp, beforeInfo.duration, verifyMode)) await runLogged(ffmpegBin, verifyArgs, log, null, signal);
    const verifyMs = Date.now() - verifyStarted;
    afterInfo.size = statSync(temp).size;
    const verdict = decide({ before: { size: beforeSize }, after: afterInfo, minSavingRatio });
    if (!verdict.keep && !allowOversize) return { id, status: 'kept', reason: verdict.reason, beforeSize, beforeInfo, afterInfo, encodeMs, verifyMs, usedEncoder, elapsedMs: Date.now() - started };
    // 硬链接发布是同卷原子的「目标不存在才创建」，并发试转不能覆盖先完成的产物。
    linkSync(temp, destination);
    return { id, status: 'produced', outputPath: destination, beforeSize, afterSize: afterInfo.size,
      saved: verdict.saved, savedRatio: verdict.ratio, beforeInfo, afterInfo, encodeMs, verifyMs, usedEncoder, elapsedMs: Date.now() - started };
  } catch (error) {
    if (error?.code === 'ABORT_ERR' || signal?.aborted) return { id, status: 'aborted', reason: '用户主动安全停止', beforeSize, beforeInfo };
    return { id, status: 'failed', reason: error.message, beforeSize, beforeInfo };
  }
  finally { if (workDir) rmSync(workDir, { recursive: true, force: true }); }
}

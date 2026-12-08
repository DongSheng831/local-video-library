// 离线维护：默认只按报告预演；--apply 必须提供全量备份目录。
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { progressBar, readJson } from './lib/common.mjs';
import { runBatch, recoverBatch, validateBatchOptions } from './lib/maintenance.mjs';
import { human } from './lib/transcode.mjs';
import { computeVideoWork, createBatchEtaEstimator, createByteEtaEstimator, formatClockTime, formatEtaShort, readCalibration, writeCalibration } from './lib/transcode-eta.mjs';

export function parseArgs(argv) {
  const options = {data:'data',report:'probe-report.json',apply:false,top:25,crf:28,preset:'veryfast',minSaving:0.15,encoder:'libx265',backupScope:'full',verifyMode:'full'};
  const names = {'--data':'data','--report':'report','--backup':'backup','--backup-scope':'backupScope','--ffmpeg':'ffmpeg','--ffprobe':'ffprobe',
    '--top':'top','--crf':'crf','--preset':'preset','--min-saving':'minSaving','--encoder':'encoder','--concurrency':'concurrency','--eta-cal':'etaCal','--verify-mode':'verifyMode'};
  const numeric = new Set(['top','crf','minSaving','concurrency']);
  for (let i=0;i<argv.length;i++) {
    const arg=argv[i];
    if(arg==='--apply')options.apply=true;
    else if(arg==='--apply=false')options.apply=false;
    else if(arg==='--all')options.top=Number.MAX_SAFE_INTEGER;
    else if(arg==='--recover')options.recover=true;
    else if(arg==='--help')options.help=true;
    else if(names[arg]) {
      const value=argv[++i]; if(!value || value.startsWith('--'))throw new Error(`${arg} 缺少参数`);
      options[names[arg]]=numeric.has(names[arg])?Number(value):value;
    } else throw new Error(`未知参数 ${arg}；安全模式不支持缩放，请使用 --help`);
  }
  validateBatchOptions(options);
  if(options.apply&&options.recover)throw new Error('--apply 和 --recover 不能同时使用');
  return options;
}
function clock(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`;
}
function createProgressRenderer({ report = null, encoder = 'libx265', preset = 'veryfast', crf = 28, etaCalPath = '' } = {}) {
  const tty = Boolean(process.stdout.isTTY);
  let lastLen = 0, lastAt = 0;
  const candidates = Array.isArray(report?.candidates) ? report.candidates : [];
  const candMap = new Map(candidates.map(c => [c.id, c]));
  const calKey = `${encoder}:${preset}:${crf}`;
  const batchEta = createBatchEtaEstimator({
    items: candidates.map(c => ({ id: c.id, work: computeVideoWork(c) })),
    initialCalibration: etaCalPath ? readCalibration(etaCalPath, calKey) : null
  });
  const byteEta = createByteEtaEstimator();
  let curId = null;
  const etaText = () => {
    const est = batchEta.estimate();
    return est.remainingSec === null ? ' | 估算中' : ` | 剩约 ${formatEtaShort(est.remainingSec)}（预计 ${formatClockTime(est.estimatedEndAt)}）`;
  };
  const clear = () => {
    if (!tty || !lastLen) return;
    process.stdout.write(`\r${' '.repeat(lastLen)}\r`);
    lastLen = 0;
  };
  const write = (line, force = false) => {
    const now = Date.now();
    if (!force && now - lastAt < 250) return;
    lastAt = now;
    if (!tty) return;
    const pad = lastLen > line.length ? ' '.repeat(lastLen - line.length) : '';
    process.stdout.write(`\r${line}${pad}`);
    lastLen = line.length;
  };
  const update = event => {
    if (event.stage === 'backup-scan') {
      const ratio = event.bytesTotal > 0 ? event.bytesDone / event.bytesTotal : event.index / Math.max(1, event.total);
      write(`[1/2 扫描源库] ${progressBar(ratio)} (${human(event.bytesDone)}/${human(event.bytesTotal)} · ${event.index}/${event.total}) | 按 Q 停止`, event.index === event.total);
    } else if (event.stage === 'backup-copy-start') {
      byteEta.start(event.bytesTotal);
    } else if (event.stage === 'backup-copy') {
      const r = byteEta.update(event.bytesDone);
      const eta = r.remainingSec !== null && r.remainingSec !== undefined ? ` · 剩 ${formatEtaShort(r.remainingSec)}（预计 ${formatClockTime(r.estimatedEndAt)}）` : '';
      const ratio = event.bytesTotal > 0 ? event.bytesDone / event.bytesTotal : event.index / Math.max(1, event.total);
      write(`[1/2 备份校验] ${progressBar(ratio)} (${human(event.bytesDone)}/${human(event.bytesTotal)} · ${event.index}/${event.total} · ${human(r.speedBps || 0)}/s${eta}) | 按 Q 停止`, event.index === event.total);
      if (event.index === event.total) clear();
    } else if (event.stage === 'encode') {
      if (curId !== event.id) {
        curId = event.id;
        const c = candMap.get(event.id) || {};
        batchEta.startItem(event.id, { ...c, duration: event.totalSec || c.duration, width: event.width || c.width, height: event.height || c.height, fps: event.fps || c.fps });
      }
      batchEta.updateEncodeProgress(event.doneSec, event.totalSec);
      const ratio = event.totalSec > 0 ? Math.min(1, event.doneSec / event.totalSec) : 0;
      const spd = event.speed ? ` · ${event.speed}` : '';
      write(`[2/2 压缩 ${event.index}/${event.total}] ${progressBar(ratio)} | ${clock(event.doneSec)}/${clock(event.totalSec)}${spd}${etaText()} | 已省 ${human(event.savedTotal || 0)} | 按 Q 停止`);
    } else if (event.stage === 'verify') {
      batchEta.startVerify();
      write(`[2/2 解码校验 ${event.index}/${event.total}] ${event.id.slice(0, 8)} (${human(event.beforeSize || 0)}) | 校验音视频流…${etaText()} | 按 Q 停止`, true);
    }
  };
  const onResult = result => {
    batchEta.finishItem({ id: result.id, encodeMs: result.encodeMs, verifyMs: result.verifyMs, totalMs: result.totalMs, skipped: result.status === 'skipped' || result.status === 'failed' || result.status === 'aborted' });
    curId = null;
    if (etaCalPath) writeCalibration(etaCalPath, calKey, batchEta.exportCalibration());
  };
  return { update, clear, onResult };
}
function attachGracefulStop(controller, progress) {
  let requested = false;
  const requestStop = () => {
    if (requested) return;
    requested = true;
    progress?.clear();
    console.log('\n收到安全停止指令：正在中止当前任务并清理临时文件（已压缩完成的视频会保留）...');
    controller.abort();
  };
  process.on('SIGINT', requestStop);
  process.on('SIGTERM', requestStop);
  let onKey = null;
  let wasRaw = false;
  if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') {
    wasRaw = Boolean(process.stdin.isRaw);
    try {
      process.stdin.setRawMode(true);
      process.stdin.resume();
      onKey = chunk => {
        const text = chunk.toString('utf8');
        if (text.includes('q') || text.includes('Q') || text.includes('\x03')) requestStop();
      };
      process.stdin.on('data', onKey);
    } catch {}
  }
  return () => {
    process.off('SIGINT', requestStop);
    process.off('SIGTERM', requestStop);
    if (onKey) {
      process.stdin.off('data', onKey);
      try { process.stdin.setRawMode(wasRaw); } catch {}
      try { process.stdin.pause(); } catch {}
    }
  };
}
async function main() {
  const options=parseArgs(process.argv.slice(2));
  if(options.help) {
    console.log(`预演：node scripts/transcode-batch.mjs --report probe-report.json --all
执行：node scripts/transcode-batch.mjs --report probe-report.json --all --apply --backup D:/映库备份/本次新目录
恢复：node scripts/transcode-batch.mjs --recover --backup D:/映库备份/本次新目录
可选：--data data --backup-scope full|candidates --ffmpeg ffmpeg --ffprobe ffprobe --crf 28 --preset veryfast --min-saving 0.15 --encoder auto|hevc_nvenc|hevc_qsv|hevc_amf|libx265|libx264 --verify-mode full|fast
--backup-scope candidates 仅备份数据库与本次候选原片，大幅节省备份空间；仍支持完整 --recover 恢复。
仅普通 MP4/M4V；不缩放、音频复制；服务必须停止。首次中断须先恢复，再继续。`);
    return;
  }
  if(options.recover) {
    const result=await recoverBatch(options);console.log(`已恢复 ${result.restored} 个视频；标题、收藏和观看进度保留。`);return;
  }
  // 不读库内目录、数据库或媒体；只有 apply 才接触库。
  const report = readJson(resolve(options.report));
  console.log(options.apply?`真实执行（备份范围：${options.backupScope === 'candidates' ? '仅候选视频+数据库' : '整库'}）：先备份，再逐个转码校验与更新元数据（随时按 Q 或 Ctrl+C 安全停止）。`:'预演：仅读取报告，不改任何库内文件。');
  const progress = options.apply ? createProgressRenderer({ report, encoder: options.encoder, preset: options.preset, crf: options.crf, etaCalPath: options.etaCal ? resolve(options.etaCal) : '' }) : null;
  let controller = null;
  let detachStop = () => {};
  if (progress) {
    options.onProgress = progress.update;
    controller = new AbortController();
    options.signal = controller.signal;
    detachStop = attachGracefulStop(controller, progress);
  }
  options.onResult=result=>{progress?.onResult(result);progress?.clear();console.log(`${result.id} ${result.status}${result.reason?'：'+result.reason:''}${result.saved>0?'，节省 '+human(result.saved):''}`);};
  try {
    const result=await runBatch(report,options);
    progress?.clear();
    if(result.dryRun) { console.log(`候选 ${result.plan.length} 个`);for(const id of result.plan)console.log(id); }
    else if (result.stoppedEarly) {
      const replacedCount = result.results.filter(r => r.status === 'replaced').length;
      console.log(`已安全无损停止：已保留 ${replacedCount} 个压缩成果（节省 ${human(result.saved || 0)}），未完成的视频保持原样，维护锁已清理。${result.backup ? ` 备份：${result.backup}` : ''}`);
    } else {
      console.log(`完成：替换 ${result.results.filter(r=>r.status==='replaced').length} 个，节省 ${human(result.saved||0)}。大小和指纹已同步。备份：${result.backup||'无候选，未执行'}`);
      if(result.results.some(r=>r.status==='failed'))process.exitCode=1;
    }
  } finally {
    detachStop();
    progress?.clear();
  }
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  main().catch(error=>{console.error(error.message);console.error('若已建立维护标记，请使用原 --backup 目录运行 --recover；不要手动删除标记。');process.exitCode=1;});
}

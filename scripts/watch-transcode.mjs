// 只读实时进度条：独立终端观察正在运行的 transcode-batch.mjs，不写任何文件、不打开数据库、不抢占锁。
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { human, progressBar, readJsonSafe, summarizeResults } from './lib/common.mjs';
import { computeVideoWork, createByteEtaEstimator, formatClockTime } from './lib/transcode-eta.mjs';

const IGNORE_ROOT_NAMES = new Set(['service.lock', 'service.lock.claim', 'runtime.json', '.video-maintenance.json', 'temp']);

function parseArgs(argv) {
  const options = {
    data: 'data',
    report: '_dbcheck/probe-report-auto.json',
    backup: '',
    interval: 2000,
    once: false,
    help: false
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--once') options.once = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--data') options.data = argv[++i] ?? options.data;
    else if (arg === '--report') options.report = argv[++i] ?? options.report;
    else if (arg === '--backup') options.backup = argv[++i] ?? '';
    else if (arg === '--interval') options.interval = Math.max(500, Number(argv[++i]) || 2000);
    else throw new Error(`未知参数: ${arg}`);
  }
  return options;
}

function statSafe(path) {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

function scanTree(dir, isRoot = false) {
  let files = 0;
  let bytes = 0;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return { files: 0, bytes: 0, accessible: false };
  }
  for (const entry of entries) {
    if (isRoot && IGNORE_ROOT_NAMES.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = scanTree(full, false);
      files += sub.files;
      bytes += sub.bytes;
    } else if (entry.isFile()) {
      const st = statSafe(full);
      if (st) {
        files++;
        bytes += st.size;
      }
    }
  }
  return { files, bytes, accessible: true };
}

function formatDuration(totalSeconds) {
  const sec = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s`;
  if (m > 0) return `${m}m ${String(s).padStart(2, '0')}s`;
  return `${s}s`;
}

function findActiveOutput(workDir) {
  let entries;
  try {
    entries = readdirSync(workDir, { withFileTypes: true });
  } catch {
    return null;
  }
  let newest = null;
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('.transcode-')) continue;
    const out = join(workDir, entry.name, 'output.mp4');
    const st = statSafe(out);
    if (st && (!newest || st.mtimeMs > newest.mtimeMs)) {
      newest = { path: out, size: st.size, mtimeMs: st.mtimeMs };
    }
  }
  return newest;
}

function resolveStartedAt(dataDir, backupDir, fallback) {
  const lockPath = join(dataDir, 'service.lock');
  const lock = readJsonSafe(lockPath);
  if (Number.isFinite(lock?.startedAt)) return lock.startedAt;
  const st = statSafe(lockPath) || statSafe(backupDir);
  if (st) return st.birthtimeMs || st.mtimeMs;
  return fallback;
}

function statusLabel(status) {
  return ({ replaced: '已替换', kept: '保留原件', skipped: '已跳过', failed: '失败' })[status] || status;
}

const options = parseArgs(process.argv.slice(2));
if (options.help) {
  console.log('用法: node scripts/watch-transcode.mjs --backup <备份目录> [--data data] [--report _dbcheck/probe-report-auto.json] [--interval 2000] [--once]');
  process.exit(0);
}

const dataDir = resolve(options.data);
const marker = readJsonSafe(join(dataDir, '.video-maintenance.json'));
const backupDir = options.backup ? resolve(options.backup) : (marker?.backup ? resolve(marker.backup) : '');
if (!backupDir) {
  console.error('请提供 --backup <备份目录>（例如 --backup E:\\YingkuBackup\\2026-11-25）。');
  process.exit(1);
}

const reportData = readJsonSafe(resolve(options.report));
const candidates = Array.isArray(reportData?.candidates) ? reportData.candidates : [];
const candidateMap = new Map(candidates.map(c => [c.id, c]));
const sourceStats = scanTree(dataDir, true);
const monitorStart = Date.now();
const byteEta = createByteEtaEstimator();
let byteEtaStarted = false;

function renderSnapshot() {
  const now = Date.now();
  const startedAt = resolveStartedAt(dataDir, backupDir, monitorStart);
  const elapsedSec = (now - startedAt) / 1000;
  const hasLock = existsSync(join(dataDir, 'service.lock'));
  const maintenance = readJsonSafe(join(dataDir, '.video-maintenance.json'));
  const backupDataDir = join(backupDir, 'data');
  const manifest = readJsonSafe(join(backupDir, 'manifest.json'));
  const journal = readJsonSafe(join(backupDir, 'journal.json'));

  const lines = [];
  lines.push('================ 映库批量压缩实时监控（只读） ================');
  lines.push(`时间: ${new Date(now).toLocaleTimeString()} | 已运行: ${formatDuration(elapsedSec)}`);
  lines.push(`库目录: ${dataDir}`);
  lines.push(`备份目录: ${backupDir}`);
  lines.push('');

  if (journal?.complete) {
    const results = Array.isArray(journal.results) ? journal.results : [];
    const { counts, saved } = summarizeResults(results);
    lines.push('阶段: 已完成');
    lines.push(`总进度: ${progressBar(1, 28)} (${results.length} / ${candidates.length || results.length})`);
    lines.push(`结果统计: 已替换 ${counts.replaced} | 保留 ${counts.kept} | 跳过 ${counts.skipped} | 失败 ${counts.failed}`);
    lines.push(`累计节省空间: ${human(saved)}`);
    return { text: lines.join('\n'), done: true };
  }

  if (journal) {
    const results = Array.isArray(journal.results) ? journal.results : [];
    const doneIds = new Set(results.map(r => r.id));
    const total = candidates.length || results.length || 1;
    const { counts, saved } = summarizeResults(results);

    lines.push('阶段: [2/2] 正在逐个转码、校验并原子替换');
    if (!hasLock) lines.push('注意: 未检测到 service.lock，原转码进程可能已中断退出，请检查原窗口输出。');
    lines.push(`批次进度: ${progressBar(results.length / total, 28)} (${results.length} / ${total})`);
    lines.push(`统计: 已替换 ${counts.replaced} | 保留原件 ${counts.kept} | 跳过 ${counts.skipped} | 失败 ${counts.failed} | 累计节省: ${human(saved)}`);

    const active = candidates.find(c => !doneIds.has(c.id));
    let doneWork = 0, doneSec = 0;
    for (const r of results) {
      const c = candidateMap.get(r.id);
      const sec = (r.totalMs || r.elapsedMs || 0) / 1000;
      if (c && sec > 0 && (r.status === 'replaced' || r.status === 'kept')) { doneWork += computeVideoWork(c); doneSec += sec; }
    }
    if (doneWork > 0 && doneSec > 0) {
      const secPerWork = doneSec / doneWork;
      let leftWork = 0;
      for (const c of candidates) if (!doneIds.has(c.id)) leftWork += computeVideoWork(c);
      const leftSec = leftWork * secPerWork;
      if (leftWork > 0) lines.push(`预计剩余: ${formatDuration(leftSec)}（预计 ${formatClockTime(now + leftSec * 1000)} 完成，按已完成视频的实测速度推算）`);
    } else if (candidates.length) {
      lines.push('预计剩余: 估算中（完成第一个视频后显示）');
    }
    if (active) {
      const sizeStr = active.sizeHuman || (active.size ? human(active.size) : '未知大小');
      const durStr = active.duration ? formatDuration(active.duration) : '未知时长';
      lines.push(`当前处理: ${active.id} (${sizeStr}, 片长 ${durStr})`);
    }
    const runId = journal.runId || maintenance?.runId;
    if (runId) {
      const out = findActiveOutput(join(dataDir, 'temp', `compression-${runId}`));
      if (out) {
        const ageSec = Math.max(0, (now - out.mtimeMs) / 1000);
        lines.push(`正在编码 output.mp4: ${human(out.size)}（${ageSec < 2 ? '刚刚写入' : `${ageSec.toFixed(0)} 秒前更新`}）`);
      }
    }
    if (results.length) {
      lines.push('');
      lines.push('最近完成:');
      for (const r of results.slice(-5).reverse()) {
        const orig = candidateMap.get(r.id);
        const sizeNote = orig?.sizeHuman ? ` (${orig.sizeHuman})` : '';
        const extra = r.saved > 0 ? ` · 省 ${human(r.saved)}` : (r.reason ? ` · ${r.reason}` : '');
        lines.push(`  - ${r.id.slice(0, 8)}${sizeNote} [${statusLabel(r.status)}]${extra}`);
      }
    }
    return { text: lines.join('\n'), done: false };
  }

  const backupScan = scanTree(backupDataDir, false);
  if (backupScan.accessible) {
    const totalBytes = Math.max(1, sourceStats.bytes);
    const ratio = Math.min(1, backupScan.bytes / totalBytes);
    if (!byteEtaStarted) { byteEta.start(totalBytes, now, backupScan.bytes); byteEtaStarted = true; }
    const eta = byteEta.update(backupScan.bytes, now);
    const speedBps = eta.speedBps || 0;
    const etaStr = eta.remainingSec ? `${formatDuration(eta.remainingSec)}（预计 ${formatClockTime(eta.estimatedEndAt)} 完成）` : (manifest ? '即将进入转码' : '估算中');

    lines.push('阶段: [1/2] 正在备份并逐文件校验 SHA-256');
    if (!hasLock) lines.push('注意: 未检测到 service.lock，原进程可能已中止或尚未继续，请检查原窗口输出。');
    lines.push(`备份进度: ${progressBar(ratio, 28)} (${human(backupScan.bytes)} / ${human(sourceStats.bytes)})`);
    lines.push(`文件数: ${backupScan.files} / ${sourceStats.files} | 复制速度: ${speedBps > 0 ? `${human(speedBps)}/s` : '--'} | 预计剩余: ${etaStr}`);
    if (backupScan.bytes >= sourceStats.bytes * 0.995 && !manifest) {
      lines.push('提示: 数据复制已接近完成，正在校验 SHA-256 与建立维护清单…');
    }
    return { text: lines.join('\n'), done: false };
  }

  if (hasLock) {
    lines.push('阶段: [1/2] 正在清点源库并计算备份前 SHA-256 摘要（或等待备份目录创建）');
    lines.push(`源库规模: ${sourceStats.files} 个文件，共 ${human(sourceStats.bytes)}`);
    if (!existsSync(backupDir)) {
      lines.push('说明: 当前阶段在内存中计算源库哈希，完成后会立即开始向备份目录复制文件。');
    }
    return { text: lines.join('\n'), done: false };
  }

  lines.push('状态: 未检测到运行中的转码维护（无 service.lock、备份目录或维护日志）。');
  lines.push('提示: 确认已按正确命令启动 transcode-batch.mjs，或检查 --backup 路径是否正确。');
  return { text: lines.join('\n'), done: false };
}

function draw() {
  const { text, done } = renderSnapshot();
  if (!options.once && process.stdout.isTTY) process.stdout.write('\x1b[2J\x1b[H');
  console.log(text);
  if (!options.once) console.log('\n按 Ctrl+C 退出监控（不会中断正在运行的转码进程）。');
  return done;
}

const finished = draw();
if (options.once || finished) process.exit(0);

const timer = setInterval(() => {
  if (draw()) {
    clearInterval(timer);
    process.exit(0);
  }
}, options.interval);

process.on('SIGINT', () => {
  clearInterval(timer);
  console.log('\n已退出监控，转码任务仍在原窗口继续运行。');
  process.exit(0);
});

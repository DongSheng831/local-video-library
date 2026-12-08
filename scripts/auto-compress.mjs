// 一键智能瘦身：自动探测新高码率 MP4/M4V 视频 → 停服精简备份 → 实时进度条压缩 → 重启映库并展示明细。
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, statfsSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { human, pickBinary, PROJECT_ROOT, readJsonSafe, writeJsonAtomic } from './lib/common.mjs';
import { detectBestEncoder, ffprobeJson, getSkipReason, summarize, VALID_VERIFY_MODES } from './lib/transcode.mjs';
import { computeVideoWork, formatEtaShort, readCalibration } from './lib/transcode-eta.mjs';

const LOCAL_URL = 'http://127.0.0.1:47821';

export function parseArgs(argv) {
  const options = {
    minBpp: 0.05,
    maxBatchGb: 0,
    crf: 27,
    preset: 'superfast',
    encoder: 'auto',
    verifyMode: 'fast',
    backupRoot: existsSync('E:\\') ? 'E:\\YingkuBackup' : 'C:\\YingkuBackup',
    data: 'data',
    dryRun: false,
    retrySkipped: false,
    singleBatch: false,
    noKeepAwake: false
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') options.dryRun = true;
    else if (a === '--retry-skipped') options.retrySkipped = true;
    else if (a === '--single-batch') options.singleBatch = true;
    else if (a === '--no-keep-awake') options.noKeepAwake = true;
    else if (a === '--min-bpp') options.minBpp = Number(argv[++i]);
    else if (a === '--max-batch-gb') options.maxBatchGb = Math.max(0, Number(argv[++i]) || 0);
    else if (a === '--crf') options.crf = Number(argv[++i]);
    else if (a === '--preset') options.preset = argv[++i];
    else if (a === '--encoder') options.encoder = argv[++i];
    else if (a === '--verify-mode') {
      options.verifyMode = argv[++i];
      if (!VALID_VERIFY_MODES.includes(options.verifyMode)) throw new Error('verify-mode 无效，仅支持 full 或 fast');
    }
    else if (a === '--backup-root') options.backupRoot = argv[++i];
    else if (a === '--data') options.data = argv[++i];
    else throw new Error(`未知参数: ${a}`);
  }
  return options;
}

function runInherited(cmd, args) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(cmd, args, { cwd: PROJECT_ROOT, stdio: 'inherit', windowsHide: false });
    child.once('error', rejectPromise);
    child.once('close', code => resolvePromise(code ?? 1));
  });
}

async function askQuestion(prompt) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(prompt)).trim().toLowerCase();
  } finally {
    rl.close();
  }
}

async function getServiceState(dataDir) {
  let health = null;
  try {
    const res = await fetch(`${LOCAL_URL}/health`, { signal: AbortSignal.timeout(1500) });
    if (res.ok) health = await res.json();
  } catch {}
  const runtime = readJsonSafe(join(dataDir, 'runtime.json'));
  const running = Boolean(health?.app === 'local-video-library');
  const lan = Boolean(health?.lan ?? runtime?.lan ?? false);
  return { running, lan, controlSecret: runtime?.controlSecret || null };
}

async function stopService(dataDir, state) {
  if (state.controlSecret) {
    try {
      await fetch(`${LOCAL_URL}/internal/stop`, {
        method: 'POST',
        headers: { 'x-local-stop-token': state.controlSecret },
        signal: AbortSignal.timeout(3000)
      });
    } catch {}
  }
  for (let i = 0; i < 100; i++) {
    const up = await getServiceState(dataDir);
    if (!up.running && !existsSync(join(dataDir, 'service.lock'))) return;
    await new Promise(r => setTimeout(r, 150));
  }
  const code = await runInherited('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(PROJECT_ROOT, 'scripts', 'stop.ps1')]);
  if (code !== 0 || existsSync(join(dataDir, 'service.lock'))) {
    throw new Error('未能停止正在运行的映库服务，请先手动运行「停止映库.cmd」再重试。');
  }
}

async function startService(lan) {
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(PROJECT_ROOT, 'scripts', 'launch.ps1'), '-NoBrowser'];
  if (lan) args.push('-Lan');
  const code = await runInherited('powershell.exe', args);
  if (code !== 0) console.log('提示：自动重启映库未成功，请手动双击「启动映库.cmd」或「启动映库-局域网.cmd」。');
}

function stampNow() {
  const d = new Date(), p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function getFreeBytes(dirPath) {
  try {
    mkdirSync(dirPath, { recursive: true });
    const st = statfsSync(dirPath);
    return Number(st.bavail) * Number(st.bsize);
  } catch {
    return null;
  }
}

function startKeepAwake() {
  if (process.platform !== 'win32') return () => {};
  try {
    const psScript = [
      "Add-Type -MemberDefinition '[DllImport(\"kernel32.dll\")]public static extern uint SetThreadExecutionState(uint esFlags);' -Name Pwr -Namespace Win32;",
      "[Win32.Pwr]::SetThreadExecutionState(2147483649) | Out-Null;",
      "[void][Console]::In.ReadLine();"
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

export function selectBatchByBudget(allCandidates, backupBudgetBytes, dataFreeBytes = null) {
  if (!Number.isFinite(backupBudgetBytes) || backupBudgetBytes <= 0) return [];
  const chosen = [];
  let sum = 0;
  const gib = 1024 ** 3;
  for (const item of allCandidates) {
    const sz = Number(item.size) || 0;
    if (sz <= 0 || sum + sz > backupBudgetBytes) continue;
    if (dataFreeBytes !== null && sz * 1.1 + gib > dataFreeBytes) continue;
    chosen.push(item);
    sum += sz;
  }
  if (!chosen.length && dataFreeBytes !== null) {
    const sorted = allCandidates
      .filter(item => {
        const sz = Number(item.size) || 0;
        return sz > 0 && sz <= backupBudgetBytes && sz * 0.8 + 512 * 1024 ** 2 <= dataFreeBytes;
      })
      .sort((a, b) => a.size - b.size);
    if (sorted.length) chosen.push(sorted[0]);
  }
  return chosen;
}

async function findNewCandidates(dataDir, reportPath, options, ffprobeBin, skipMap) {
  const report = readJsonSafe(reportPath);
  const raw = (report?.all || []).filter(x => x.codec === 'h264' && x.pixFmt === 'yuv420p' && x.bpp >= options.minBpp);
  if (!raw.length) return { eligible: [], skippedRemembered: 0 };

  const db = new DatabaseSync(join(dataDir, 'library.sqlite'), { readOnly: true });
  let metaRows = new Map();
  let skippedRemembered = 0;
  try {
    const hasCompTable = Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='video_compressions'").get());
    const getRow = db.prepare('SELECT id, title, originalName, state, contentHash FROM videos WHERE id=?');
    const getComp = hasCompTable ? db.prepare('SELECT outputHash FROM video_compressions WHERE id=?') : null;
    for (const item of raw) {
      const row = getRow.get(item.id);
      if (!row || row.state !== 'ready') continue;
      if (!['.mp4', '.m4v'].includes(extname(row.originalName || '').toLowerCase())) continue;
      const comp = getComp?.get(item.id);
      if (comp && row.contentHash && comp.outputHash === row.contentHash) continue;
      if (!options.retrySkipped && skipMap[item.id]) {
        const rec = skipMap[item.id];
        if (!rec.hash || !row.contentHash || rec.hash === row.contentHash) {
          skippedRemembered++;
          continue;
        }
      }
      metaRows.set(item.id, { ...item, title: row.title, originalName: row.originalName, contentHash: row.contentHash || null });
    }
  } finally {
    db.close();
  }

  const eligible = [];
  for (const item of metaRows.values()) {
    if (item.skipReason !== undefined) {
      if (item.skipReason) continue;
      eligible.push(item);
      continue;
    }
    try {
      const info = summarize(await ffprobeJson(ffprobeBin, join(dataDir, 'videos', item.id)));
      if (getSkipReason(info)) continue;
      eligible.push(item);
    } catch {}
  }
  return { eligible: eligible.sort((a, b) => (b.bpp || 0) - (a.bpp || 0) || b.size - a.size), skippedRemembered };
}

function writeAutoReport(reportPath, candidates, minBpp) {
  const totalBytes = candidates.reduce((s, x) => s + x.size, 0);
  writeJsonAtomic(reportPath, {
    generatedAt: new Date().toISOString(),
    sourceReport: 'probe-report.json',
    filter: `h264 + yuv420p + bpp >= ${minBpp}`,
    count: candidates.length,
    totalBytes,
    totalHuman: human(totalBytes),
    candidates
  });
}

function pickNextBatch(candidates, backupRoot, dataDir, capBytes, reserveBytes) {
  const backupFree = getFreeBytes(backupRoot);
  const dataFree = getFreeBytes(dataDir);
  const budget = backupFree !== null ? Math.min(capBytes, Math.max(0, backupFree - reserveBytes)) : capBytes;
  return { batch: selectBatchByBudget(candidates, budget, dataFree), budget, backupFree, dataFree };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const dataDir = resolve(PROJECT_ROOT, options.data);
  const marker = readJsonSafe(join(dataDir, '.video-maintenance.json'));
  if (marker) {
    if (options.dryRun || !marker.backup) {
      console.error('检测到上次维护尚未完成，请先执行恢复命令后再试：');
      console.error(`  node scripts/transcode-batch.mjs --recover --backup "${marker.backup}"`);
      process.exitCode = 1;
      return;
    }
    console.log('检测到上次瘦身中途中断，需要先执行安全恢复（不会丢失任何视频）。');
    console.log(`对应备份目录: ${marker.backup}`);
    const recoverAnswer = await askQuestion('\n按回车自动恢复上次中断的瘦身，输入 N 取消: ');
    if (recoverAnswer === 'n') {
      console.log('已取消。');
      return;
    }
    const recoverCode = await runInherited(process.execPath, [
      join(PROJECT_ROOT, 'scripts', 'transcode-batch.mjs'),
      '--recover',
      '--backup', marker.backup,
      '--data', dataDir
    ]);
    if (recoverCode !== 0 || existsSync(join(dataDir, '.video-maintenance.json'))) {
      throw new Error('自动恢复未成功，请检查上面的报错信息。');
    }
    console.log('恢复完成！正在继续扫描待瘦身视频...\n');
  }

  const ffmpegBin = pickBinary('ffmpeg');
  const ffprobeBin = pickBinary('ffprobe');
  const serviceBefore = await getServiceState(dataDir);

  console.log('正在扫描视频库（只读，不中断服务）...');
  const probeCode = await runInherited(process.execPath, [
    join(PROJECT_ROOT, 'scripts', 'probe-videos.mjs'),
    '--data', dataDir,
    '--out', PROJECT_ROOT,
    '--ffprobe', ffprobeBin
  ]);
  if (probeCode !== 0) throw new Error('媒体探测失败，请检查 ffprobe 是否可用。');

  const dbCheckDir = join(PROJECT_ROOT, '_dbcheck');
  mkdirSync(dbCheckDir, { recursive: true });
  const skipFile = join(dbCheckDir, 'auto-compress-skip.json');
  const etaCalFile = join(dbCheckDir, 'eta-calibration.json');
  const detected = options.encoder === 'auto'
    ? await detectBestEncoder(ffmpegBin)
    : { encoder: options.encoder, hardware: /nvenc|qsv|amf/.test(options.encoder), label: options.encoder };
  const etaCalKey = `${detected.encoder}:${options.preset}:${options.crf}`;
  const skipMap = readJsonSafe(skipFile) || {};

  const { eligible: allCandidates, skippedRemembered } = await findNewCandidates(dataDir, join(PROJECT_ROOT, 'probe-report.json'), options, ffprobeBin, skipMap);
  if (!allCandidates.length) {
    console.log(`\n当前没有需要瘦身的新视频（已自动跳过 ${skippedRemembered} 个此前保留原件或损坏的视频）。`);
    return;
  }

  const allTotalBytes = allCandidates.reduce((s, x) => s + x.size, 0);
  const allTotalHours = (allCandidates.reduce((s, x) => s + (x.duration || 0), 0) / 3600).toFixed(2);
  const reserveBytes = 2 * 1024 ** 3; // 备份盘始终留 2GB 安全缓冲
  const capBytes = options.maxBatchGb > 0 ? options.maxBatchGb * 1024 ** 3 : 15 * 1024 ** 3;
  const { batch: firstBatch, budget: firstBudget, backupFree: firstBackupFree, dataFree: firstDataFree } =
    pickNextBatch(allCandidates, options.backupRoot, dataDir, capBytes, reserveBytes);

  if (!firstBatch.length) {
    console.log(`\n全库还有 ${allCandidates.length} 个视频（合计 ${human(allTotalBytes)}）待瘦身，但当前空间不足以安全执行第一批：`);
    console.log(`  备份盘 (${options.backupRoot}) 剩余: ${firstBackupFree !== null ? human(firstBackupFree) : '未知'} | 数据盘剩余: ${firstDataFree !== null ? human(firstDataFree) : '未知'}`);
    console.log(`请先清理 ${options.backupRoot} 里已经确认无误的旧备份文件夹后再试。`);
    return;
  }

  const autoReport = join(dbCheckDir, 'probe-report-auto.json');
  const estBatches = Math.max(1, Math.ceil(allTotalBytes / Math.max(1, firstBudget)));
  console.log('\n===== 待瘦身全库总览 =====');
  console.log(`全部待处理: ${allCandidates.length} 个 | 合计: ${human(allTotalBytes)} | 总片长: ${allTotalHours} 小时${skippedRemembered ? ` | 已跳过坏片/保留片: ${skippedRemembered}` : ''}`);
  console.log(`运行模式: ${options.singleBatch ? '仅跑 1 批（完成后保留备份等人工确认）' : `连续自动分批跑完全部（约 ${estBatches} 批，每批全片校验通过后自动清理该批备份并续跑下一批，全程防休眠）`}`);
  console.log(`编码参数: ${detected.label} / CRF ${options.crf} / ${options.preset} / 校验: ${options.verifyMode === 'fast' ? '快速抽检' : '全片解码'} | 优先级: 码率虚高 (bpp) 从高到低`);
  const etaCal = readCalibration(etaCalFile, etaCalKey);
  if (etaCal) {
    const totalWork = allCandidates.reduce((s, x) => s + computeVideoWork(x), 0);
    const sec = (totalWork / etaCal.encodeRate) * (1 + (etaCal.overheadRatio || 0.22)) + allCandidates.length * (etaCal.fixedPerVideoSec || 1.2);
    console.log(`预计总耗时: 约 ${formatEtaShort(sec)}（按本机历史实测速度推算，含校验与哈希开销，运行中会持续校准）`);
  } else {
    console.log('预计总耗时: 首次运行暂无历史速度，压完第一个视频后即显示精确剩余时间。');
  }
  console.log(`首批预览 (${firstBatch.length} 个 / ${human(firstBatch.reduce((s, x) => s + x.size, 0))}):`);
  for (const item of firstBatch.slice(0, 8)) {
    console.log(`  - ${item.sizeHuman.padStart(9)}  [bpp ${Number(item.bpp || 0).toFixed(2)}]  ${item.title}`);
  }
  if (firstBatch.length > 8) console.log(`  ... 其余请以每批运行时显示为准`);

  if (options.dryRun) {
    writeAutoReport(autoReport, firstBatch, options.minBpp);
    console.log('\n（预演模式到此结束，未停止服务也未修改任何视频。）');
    return;
  }

  console.log('\n提示：运行中随时按 Q 或 Ctrl+C 可安全无损停止（已压完的保留，未压完的放弃并自动重启映库）。');
  const answer = await askQuestion(options.singleBatch ? '\n按回车开始停止映库并执行本批瘦身，输入 N 取消: ' : '\n按回车开始停止映库并连续瘦身直至全部跑完，输入 N 取消: ');
  if (answer === 'n') { console.log('已取消。'); return; }

  if (serviceBefore.running) {
    console.log('正在停止映库...');
    await stopService(dataDir, serviceBefore);
  }

  const stopKeepAwake = options.noKeepAwake ? () => {} : startKeepAwake();
  const remaining = [...allCandidates];
  const grand = { replaced: 0, kept: 0, skipped: 0, failed: 0, saved: 0 };
  let batchNo = 0;
  let maintenancePending = false;
  let lastKeptBackup = null;

  try {
    while (remaining.length > 0) {
      const { batch, backupFree: backupFreeBytes, dataFree: dataFreeBytes } =
        pickNextBatch(remaining, options.backupRoot, dataDir, capBytes, reserveBytes);
      if (!batch.length) {
        console.log(`\n剩余 ${remaining.length} 个视频暂无法满足安全空间要求（备份盘剩余 ${backupFreeBytes !== null ? human(backupFreeBytes) : '未知'}，数据盘剩余 ${dataFreeBytes !== null ? human(dataFreeBytes) : '未知'}），已提前收尾。`);
        break;
      }

      const batchIds = new Set(batch.map(x => x.id));
      for (let i = remaining.length - 1; i >= 0; i--) {
        if (batchIds.has(remaining[i].id)) remaining.splice(i, 1);
      }

      batchNo++;
      const batchBytes = batch.reduce((s, x) => s + x.size, 0);
      writeAutoReport(autoReport, batch, options.minBpp);

      const backupDir = join(options.backupRoot, `auto-${stampNow()}-b${batchNo}`);
      console.log(`\n========== 第 ${batchNo} 批（本批 ${batch.length} 个 / ${human(batchBytes)}，本批后还剩 ${remaining.length} 个）==========`);

      const ignoreSigint = () => {};
      process.on('SIGINT', ignoreSigint);
      let batchCode;
      try {
        batchCode = await runInherited(process.execPath, [
          join(PROJECT_ROOT, 'scripts', 'transcode-batch.mjs'),
          '--report', autoReport,
          '--all',
          '--backup-scope', 'candidates',
          '--crf', String(options.crf),
          '--preset', options.preset,
          '--encoder', options.encoder,
          '--verify-mode', options.verifyMode,
          '--ffmpeg', ffmpegBin,
          '--ffprobe', ffprobeBin,
          '--apply',
          '--eta-cal', etaCalFile,
          '--backup', backupDir
        ]);
      } finally {
        process.off('SIGINT', ignoreSigint);
      }

      const journal = readJsonSafe(join(backupDir, 'journal.json'));
      let batchFailed = 0;
      if (!journal && !existsSync(backupDir)) {
        console.log('\n已安全无损停止（本批尚未开始替换任何视频，未产生备份残留）。');
      } else if (journal?.results) {
        const db = new DatabaseSync(join(dataDir, 'library.sqlite'), { readOnly: true });
        const titleStmt = db.prepare('SELECT title, contentHash FROM videos WHERE id=?');
        const replaced = [];
        const counts = { replaced: 0, kept: 0, skipped: 0, failed: 0 };
        let savedTotal = 0;
        let skipChanged = false;
        try {
          for (const r of journal.results) {
            counts[r.status] = (counts[r.status] || 0) + 1;
            const meta = titleStmt.get(r.id);
            if (r.status === 'replaced') {
              savedTotal += r.saved || 0;
              replaced.push({
                title: meta?.title || r.id,
                before: human(r.beforeSize || 0),
                after: human(r.afterSize || 0),
                pct: Math.round((r.savedRatio || 0) * 100)
              });
            } else if (r.status === 'kept' || r.status === 'failed') {
              skipMap[r.id] = { status: r.status, hash: meta?.contentHash || null, at: Date.now(), reason: r.reason || '' };
              skipChanged = true;
            }
          }
        } finally {
          db.close();
        }
        if (skipChanged) writeJsonAtomic(skipFile, skipMap);
        batchFailed = counts.failed;
        grand.replaced += counts.replaced;
        grand.kept += counts.kept;
        grand.skipped += counts.skipped;
        grand.failed += counts.failed;
        grand.saved += savedTotal;
        if (replaced.length || journal.results.length) {
          console.log(`\n----- 第 ${batchNo} 批明细 -----`);
          for (let i = 0; i < replaced.length; i++) {
            const x = replaced[i];
            console.log(`  ${i + 1}. [${x.before} -> ${x.after}, -${x.pct}%] ${x.title}`);
          }
          console.log(`本批统计: 替换 ${counts.replaced} | 保留 ${counts.kept} | 跳过 ${counts.skipped} | 失败 ${counts.failed} | 本批节省: ${human(savedTotal)} | 累计已省: ${human(grand.saved)}`);
        }
      }

      maintenancePending = existsSync(join(dataDir, '.video-maintenance.json'));
      if (maintenancePending) {
        console.log(`\n注意：维护未完成，请运行恢复命令：\n  node scripts/transcode-batch.mjs --recover --backup "${backupDir}"`);
        break;
      }

      const stoppedEarly = (!journal && !existsSync(backupDir)) || Boolean(journal?.stoppedEarly);
      if (stoppedEarly) {
        if (journal?.stoppedEarly && (journal.entries?.length || 0) === 0 && existsSync(backupDir)) {
          rmSync(backupDir, { recursive: true, force: true });
          console.log('\n已安全停止：本批尚未替换任何视频，已自动清理未使用的临时备份目录，不占 E 盘空间。');
        } else if (existsSync(backupDir)) {
          lastKeptBackup = backupDir;
        }
        break;
      }

      if (options.singleBatch) {
        if (existsSync(backupDir) && batchCode === 0 && journal?.complete && batchFailed === 0) {
          lastKeptBackup = backupDir;
        }
        break;
      }

      if (existsSync(backupDir) && journal?.complete) {
        rmSync(backupDir, { recursive: true, force: true });
        console.log(`第 ${batchNo} 批全片解码校验通过，已自动清理临时备份 (${backupDir})，准备继续下一批...`);
      }
    }
  } finally {
    stopKeepAwake();
  }

  console.log(`\n===== 全部瘦身汇总（共 ${batchNo} 批）=====`);
  console.log(`替换 ${grand.replaced} | 保留 ${grand.kept} | 跳过 ${grand.skipped} | 失败 ${grand.failed} | 累计节省: ${human(grand.saved)} | 剩余未处理: ${remaining.length}`);

  if (serviceBefore.running && !maintenancePending) {
    console.log('\n正在恢复启动映库...');
    await startService(serviceBefore.lan);
  }

  if (lastKeptBackup && existsSync(lastKeptBackup) && !maintenancePending) {
    const clean = await askQuestion(`\n抽查已替换视频确认没问题后，输入 Y 自动删除保留备份 (${lastKeptBackup}) 腾出空间，直接回车或输入 N 保留备份退出: `);
    if (clean === 'y') {
      rmSync(lastKeptBackup, { recursive: true, force: true });
      console.log('已删除备份目录，空间已释放。');
    } else {
      console.log(`已保留备份目录：${lastKeptBackup}`);
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    console.error(`\n执行失败: ${err.message}`);
    process.exitCode = 1;
  });
}

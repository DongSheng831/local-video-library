// 映库 · 离线文件夹导入工具（按目录结构自动生成分组与标签）
//
// 安全约定：
//   - 默认只做预演（dry-run），不修改数据库或复制文件。
//   - 真正写入必须加 --apply，且服务必须处于停止状态（不能存在 service.lock）。
//   - 默认根据目录层级映射分组与标签，并与已有库内视频按 SHA-256 字节去重。

import { copyFileSync, existsSync, lstatSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore } from '../src/store.mjs';
import { hashFileSync } from '../src/media.mjs';
import { isFolderVideoName, parseFolderClassification } from '../public/upload.js';
import { isPathInside, pickBinary } from './lib/common.mjs';
import { ffprobeJson, summarize } from './lib/transcode.mjs';

const VALID_MODES = new Set(['first', 'leaf', 'tagsOnly', 'manual']);

export function parseImportArgs(argv) {
  const options = {
    source: '',
    data: 'data',
    mode: 'first',
    group: '',
    apply: false,
    probe: false,
    ffprobe: ''
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--source') options.source = argv[++i] || '';
    else if (arg === '--data') options.data = argv[++i] || 'data';
    else if (arg === '--mode') options.mode = argv[++i] || 'first';
    else if (arg === '--group') options.group = argv[++i] || '';
    else if (arg === '--ffprobe') options.ffprobe = argv[++i] || '';
    else if (arg === '--apply') options.apply = true;
    else if (arg === '--probe') options.probe = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`未知参数：${arg}`);
  }
  return options;
}

function walkVideos(dir, rootDir, entries = [], stats = { skippedNonVideo: 0, skippedSymlink: 0 }) {
  for (const dirent of readdirSync(dir, { withFileTypes: true })) {
    if (dirent.name.startsWith('.')) continue;
    const full = join(dir, dirent.name);
    let st;
    try { st = lstatSync(full); } catch { continue; }
    if (st.isSymbolicLink()) { stats.skippedSymlink++; continue; }
    if (st.isDirectory()) {
      walkVideos(full, rootDir, entries, stats);
      continue;
    }
    if (!st.isFile()) continue;
    if (!isFolderVideoName(dirent.name)) {
      stats.skippedNonVideo++;
      continue;
    }
    const rel = relative(rootDir, full).replace(/\\/g, '/');
    entries.push({ fullPath: full, relativePath: rel, name: dirent.name, size: st.size });
  }
  return { entries, stats };
}

async function probeMedia(bin, file) {
  try {
    const info = summarize(await ffprobeJson(bin, file, { maxBuffer: 4 * 1024 * 1024, timeout: 15000 }));
    return {
      duration: info.duration > 0 ? info.duration : null,
      width: Number.isSafeInteger(info.width) && info.width > 0 ? info.width : null,
      height: Number.isSafeInteger(info.height) && info.height > 0 ? info.height : null
    };
  } catch {
    return { duration: null, width: null, height: null };
  }
}

export async function runFolderImport(rawOptions) {
  const options = { ...rawOptions };
  if (!options.source) throw new Error('必须指定 --source <待导入目录>');
  if (!VALID_MODES.has(options.mode)) throw new Error('--mode 必须为 first | leaf | tagsOnly | manual');

  const sourceDir = resolve(options.source);
  const dataDir = resolve(options.data || 'data');
  if (!existsSync(sourceDir) || !statSync(sourceDir).isDirectory()) {
    throw new Error(`源目录不存在或不是文件夹：${sourceDir}`);
  }
  if (isPathInside(dataDir, sourceDir)) {
    throw new Error('禁止将片库 data 目录或其子目录作为导入源');
  }
  if (options.apply && existsSync(join(dataDir, 'service.lock'))) {
    throw new Error('检测到映库正在运行（存在 service.lock）。请先双击“停止映库.cmd”后再执行导入');
  }

  const { entries, stats } = walkVideos(sourceDir, sourceDir);
  const defaultGroupName = String(options.group || '').trim().slice(0, 100) || null;
  const plan = entries.map(entry => {
    const mapped = parseFolderClassification(entry.relativePath, options.mode);
    return {
      ...entry,
      groupName: mapped.groupName || defaultGroupName,
      tags: mapped.tags
    };
  });

  const plannedGroups = [...new Set(plan.map(p => p.groupName).filter(Boolean))];
  const summary = {
    mode: options.mode,
    apply: Boolean(options.apply),
    sourceDir,
    dataDir,
    totalFound: plan.length,
    skippedNonVideo: stats.skippedNonVideo,
    skippedSymlink: stats.skippedSymlink,
    plannedGroups,
    imported: 0,
    duplicates: 0,
    failed: 0,
    samples: plan.slice(0, 20).map(p => ({ relativePath: p.relativePath, groupName: p.groupName, tags: p.tags }))
  };

  if (!options.apply) return summary;

  const store = openStore(dataDir);
  const ffprobeBin = options.probe ? pickBinary('ffprobe', options.ffprobe) : null;
  try {
    let groupMap = {};
    if (plannedGroups.length > 0) {
      for (let i = 0; i < plannedGroups.length; i += 100) {
        const ensured = store.ensureGroups(plannedGroups.slice(i, i + 100));
        Object.assign(groupMap, ensured.map);
      }
    }

    for (const item of plan) {
      let created = null;
      try {
        const groupId = item.groupName ? (groupMap[item.groupName.toLowerCase()] || null) : null;
        created = store.beginVideo({
          originalName: item.name,
          expectedSize: item.size,
          groupId,
          tags: item.tags
        });
        const tempFile = store.tempPath(created.id);
        copyFileSync(item.fullPath, tempFile);
        renameSync(tempFile, store.videoPath(created.id));
        const contentHash = hashFileSync(store.videoPath(created.id));
        const done = store.completeUpload(created.id, contentHash, true);
        if (done?.duplicate) {
          summary.duplicates++;
          continue;
        }
        if (options.probe && ffprobeBin) {
          const probed = await probeMedia(ffprobeBin, store.videoPath(done.id));
          const patch = {};
          if (probed.duration) patch.duration = probed.duration;
          if (probed.width && probed.height) { patch.width = probed.width; patch.height = probed.height; }
          if (Object.keys(patch).length) store.updateVideo(done.id, patch);
        }
        summary.imported++;
      } catch {
        if (created) {
          try { rmSync(store.tempPath(created.id), { force: true }); } catch {}
          try { store.abandonUpload(created.id); } catch {}
        }
        summary.failed++;
      }
    }
  } finally {
    store.close();
  }

  return summary;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const args = parseImportArgs(process.argv.slice(2));
    if (args.help) {
      console.log('用法: node scripts/import-folder.mjs --source <目录> [--data data] [--mode first|leaf|tagsOnly|manual] [--group 默认分组] [--probe] [--apply]');
      process.exit(0);
    }
    const result = await runFolderImport(args);
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

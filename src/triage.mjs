import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { promisify } from 'node:util';
import { AppError, requireId, text } from './errors.mjs';
import { appendVideoFilters, mergeTags, normalizeTags, transaction } from './db.mjs';
import { cancelScanJob, createScanJob, probeMediaBinary, snapshotScanJob } from './ffmpeg-bin.mjs';
import {
  computeFrameFeatures,
  mergeFrameFeatures,
  compareFingerprints,
  compareDuplicateCandidates,
  clusterVideos,
  clusterDuplicates,
  duplicatePairKey,
  orderBySimilarity
} from '../public/visual-hash.js';

const execFileAsync = promisify(execFile);
const VALID_SCOPES = new Set(['ungrouped', 'all']);
const VALID_QUEUE_SCOPES = new Set(['ungrouped', 'all', 'current']);
const VALID_PRESETS = new Set(['strict', 'standard', 'loose']);
const VALID_DUP_SENSITIVITY = new Set(['high', 'standard', 'loose']);
const VALID_SORTS = new Set(['newest', 'oldest', 'duration', 'size', 'similar']);
const HEX16_RE = /^[0-9a-f]{16}$/i;

export function createTriage(db, { root, videoPath, coverPath, ffmpeg, ffprobe } = {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS video_fingerprints (
    videoId TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    mtime REAL NOT NULL DEFAULT 0,
    coverVersion INTEGER NOT NULL DEFAULT 0,
    hashes TEXT NOT NULL DEFAULT '[]',
    histogram TEXT NOT NULL DEFAULT '[]',
    flat INTEGER NOT NULL DEFAULT 0,
    updatedAt INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS video_duplicate_dismissals (
    pairKey TEXT PRIMARY KEY,
    idA TEXT NOT NULL,
    idB TEXT NOT NULL,
    createdAt INTEGER NOT NULL
  );`);

  let closed = false;
  let activeJob = null;
  let ffmpegProbePromise = null;
  let ffprobeProbePromise = null;

  function getFfmpegInfo() {
    if (!ffmpegProbePromise) ffmpegProbePromise = probeMediaBinary('ffmpeg', ffmpeg);
    return ffmpegProbePromise;
  }

  function getFfprobeInfo() {
    if (!ffprobeProbePromise) ffprobeProbePromise = probeMediaBinary('ffprobe', ffprobe);
    return ffprobeProbePromise;
  }

  async function probeMediaBasic(bin, file) {
    try {
      const { stdout } = await execFileAsync(bin, [
        '-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file
      ], { encoding: 'utf8', maxBuffer: 512 * 1024, timeout: 10000, windowsHide: true });
      const data = JSON.parse(stdout || '{}');
      const streams = Array.isArray(data.streams) ? data.streams : [];
      const vStream = streams.find(s => s.codec_type === 'video');
      const duration = Number(data.format?.duration) || Number(vStream?.duration) || 0;
      let width = Number(vStream?.width) || 0;
      let height = Number(vStream?.height) || 0;
      let rot = Number(vStream?.tags?.rotate);
      if (!Number.isFinite(rot) && Array.isArray(vStream?.side_data_list)) {
        const sd = vStream.side_data_list.find(d => Number.isFinite(Number(d?.rotation)));
        if (sd) rot = Number(sd.rotation);
      }
      if (Number.isFinite(rot) && Math.abs(rot) % 180 === 90 && width > 0 && height > 0) {
        [width, height] = [height, width];
      }
      return {
        duration: duration > 0 ? duration : null,
        width: width > 0 ? Math.round(width) : null,
        height: height > 0 ? Math.round(height) : null
      };
    } catch {
      return null;
    }
  }

  function parseRowFingerprint(row) {
    if (!row || row.hashes == null) return null;
    try {
      const hashes = JSON.parse(row.hashes);
      const histogram = JSON.parse(row.histogram);
      if (!Array.isArray(hashes) || !Array.isArray(histogram) || histogram.length !== 64) return null;
      return {
        hashes,
        histogram,
        flat: Boolean(row.flat),
        source: row.source,
        mtime: Number(row.mtime) || 0,
        coverVersion: Number(row.coverVersion) || 0
      };
    } catch {
      return null;
    }
  }

  function videoMtime(id) {
    try {
      return statSync(videoPath(id)).mtimeMs;
    } catch {
      return null;
    }
  }

  function isFreshFingerprint(row, fp) {
    if (!fp) return false;
    if (fp.source === 'ffmpeg') {
      const mtime = videoMtime(row.id);
      return mtime !== null && mtime === fp.mtime;
    }
    if (fp.source === 'cover') {
      return (Number(row.coverVersion) || 0) === fp.coverVersion;
    }
    return false;
  }

  function mapVideo(row, fp = null) {
    let tags = [];
    try { tags = JSON.parse(row.tags || '[]'); } catch {}
    return {
      id: row.id,
      title: row.title,
      originalName: row.originalName,
      tags,
      groupId: row.groupId,
      size: row.size,
      duration: row.duration,
      width: row.width,
      height: row.height,
      progress: row.progress,
      favorite: Boolean(row.favorite),
      createdAt: row.createdAt,
      lastViewedAt: row.lastViewedAt,
      coverType: row.coverType,
      coverVersion: row.coverVersion,
      missing: row.state === 'ready' && !existsSync(videoPath(row.id)),
      hasFingerprint: Boolean(fp && fp.hashes.length > 0 && !fp.flat)
    };
  }

  function loadScopedRows(scope = 'ungrouped') {
    if (!VALID_SCOPES.has(scope)) throw new AppError(400, '扫描范围不正确');
    const where = scope === 'ungrouped' ? "v.state='ready' AND v.groupId IS NULL" : "v.state='ready'";
    return db.prepare(`SELECT v.*, f.source AS fpSource, f.mtime AS fpMtime, f.coverVersion AS fpCoverVersion,
      f.hashes AS fpHashes, f.histogram AS fpHistogram, f.flat AS fpFlat
      FROM videos v LEFT JOIN video_fingerprints f ON f.videoId = v.id
      WHERE ${where} ORDER BY v.createdAt DESC, v.id`).all();
  }

  function rowFp(row) {
    return parseRowFingerprint({
      source: row.fpSource,
      mtime: row.fpMtime,
      coverVersion: row.fpCoverVersion,
      hashes: row.fpHashes,
      histogram: row.fpHistogram,
      flat: row.fpFlat
    });
  }

  function upsertFingerprint(videoId, { source, mtime = 0, coverVersion = 0, hashes, histogram, flat }) {
    db.prepare(`INSERT INTO video_fingerprints (videoId, source, mtime, coverVersion, hashes, histogram, flat, updatedAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(videoId) DO UPDATE SET
        source = excluded.source,
        mtime = excluded.mtime,
        coverVersion = excluded.coverVersion,
        hashes = excluded.hashes,
        histogram = excluded.histogram,
        flat = excluded.flat,
        updatedAt = excluded.updatedAt`)
      .run(videoId, source, mtime, coverVersion, JSON.stringify(hashes), JSON.stringify(histogram), Number(Boolean(flat)), Date.now());
  }

  async function extractSingleFrame(bin, inputPath, timestamp) {
    const args = ['-v', 'error', '-nostdin'];
    if (timestamp !== null) args.push('-ss', Number(timestamp).toFixed(2));
    args.push('-i', inputPath, '-frames:v', '1', '-vf', 'scale=16:16:flags=area', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1');
    const { stdout } = await execFileAsync(bin, args, {
      encoding: 'buffer',
      maxBuffer: 65536,
      timeout: 15000,
      windowsHide: true
    });
    if (!Buffer.isBuffer(stdout) || stdout.length < 768) return null;
    return computeFrameFeatures(stdout.subarray(0, 768), 3);
  }

  async function extractWithFfmpeg(bin, row) {
    const file = videoPath(row.id);
    const dur = Number(row.duration) || 0;
    const timestamps = dur > 3 ? [dur * 0.15, dur * 0.45, dur * 0.75] : dur > 0.5 ? [dur * 0.35] : [0];
    const frames = [];
    if (existsSync(file)) {
      for (const ts of timestamps) {
        if (closed) return false;
        try {
          const feat = await extractSingleFrame(bin, file, ts);
          if (feat) frames.push(feat);
        } catch {}
      }
    }
    if (frames.length > 0) {
      const merged = mergeFrameFeatures(frames);
      upsertFingerprint(row.id, {
        source: 'ffmpeg',
        mtime: videoMtime(row.id) ?? 0,
        coverVersion: Number(row.coverVersion) || 0,
        ...merged
      });
      return true;
    }

    const cover = coverPath(row.id);
    if (row.coverType && existsSync(cover)) {
      try {
        const feat = await extractSingleFrame(bin, cover, null);
        if (feat) {
          const merged = mergeFrameFeatures([feat]);
          upsertFingerprint(row.id, {
            source: 'cover',
            mtime: 0,
            coverVersion: Number(row.coverVersion) || 0,
            ...merged
          });
          return true;
        }
      } catch {}
    }
    return false;
  }

  async function getStatus(scope = 'ungrouped') {
    if (!VALID_SCOPES.has(scope)) throw new AppError(400, '扫描范围不正确');
    const ff = await getFfmpegInfo();
    const rows = loadScopedRows(scope);
    let indexed = 0;
    let pending = 0;
    for (const row of rows) {
      const fp = rowFp(row);
      if (isFreshFingerprint(row, fp)) indexed++;
      else pending++;
    }
    return {
      scope,
      total: rows.length,
      indexed,
      pending,
      ffmpegAvailable: ff.available,
      job: snapshotScanJob(activeJob)
    };
  }

  async function startScan({ scope = 'ungrouped', force = false } = {}) {
    if (!VALID_SCOPES.has(scope)) throw new AppError(400, '扫描范围不正确');
    if (typeof force !== 'boolean') throw new AppError(400, '参数格式不正确');
    const ff = await getFfmpegInfo();
    if (activeJob?.running) {
      const status = await getStatus(scope);
      return { ...status, mode: ff.available ? 'ffmpeg' : 'browser-cover', pendingIds: [] };
    }

    const rows = loadScopedRows(scope);
    const pendingRows = rows.filter(row => force || !isFreshFingerprint(row, rowFp(row)));

    if (!ff.available) {
      const pendingIds = pendingRows
        .filter(row => row.coverType && existsSync(coverPath(row.id)))
        .map(row => row.id);
      const status = await getStatus(scope);
      return { ...status, mode: 'browser-cover', pendingIds };
    }

    activeJob = createScanJob(scope, pendingRows, row => extractWithFfmpeg(ff.bin, row), () => closed);

    const status = await getStatus(scope);
    return { ...status, mode: 'ffmpeg', pendingIds: [] };
  }

  function cancelScan() {
    return cancelScanJob(activeJob);
  }

  function saveClientFingerprints(items) {
    if (!Array.isArray(items) || items.length < 1 || items.length > 100) {
      throw new AppError(400, '指纹数据需为 1–100 条');
    }
    const validated = items.map(item => {
      if (!item || typeof item !== 'object') throw new AppError(400, '指纹项格式不正确');
      const videoId = requireId(item.videoId);
      const row = db.prepare("SELECT id, state, coverVersion FROM videos WHERE id=?").get(videoId);
      if (!row || row.state !== 'ready') throw new AppError(404, '视频不存在或未就绪');
      if (!Array.isArray(item.hashes) || item.hashes.length < 1 || item.hashes.length > 5) {
        throw new AppError(400, '指纹哈希格式不正确');
      }
      const hashes = item.hashes.map(h => {
        if (typeof h !== 'string' || !HEX16_RE.test(h)) throw new AppError(400, '指纹哈希格式不正确');
        return h.toLowerCase();
      });
      if (!Array.isArray(item.histogram) || item.histogram.length !== 64 ||
        !item.histogram.every(v => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 256)) {
        throw new AppError(400, '颜色直方图格式不正确');
      }
      if (typeof item.flat !== 'boolean') throw new AppError(400, '平淡帧标记格式不正确');
      return {
        videoId,
        coverVersion: Number(row.coverVersion) || 0,
        hashes,
        histogram: item.histogram.map(v => Math.round(v)),
        flat: item.flat
      };
    });

    transaction(db, () => {
      for (const entry of validated) {
        upsertFingerprint(entry.videoId, {
          source: 'cover',
          mtime: 0,
          coverVersion: entry.coverVersion,
          hashes: entry.hashes,
          histogram: entry.histogram,
          flat: entry.flat
        });
      }
    });
    return { saved: validated.length };
  }

  function queue(query = {}) {
    const scope = query.scope || 'ungrouped';
    if (!VALID_QUEUE_SCOPES.has(scope)) throw new AppError(400, '分拣范围不正确');
    const sort = query.sort || 'newest';
    if (!VALID_SORTS.has(sort)) throw new AppError(400, '排序方式不正确');

    let where = "v.state='ready'";
    const values = [];

    if (query.ids) {
      const rawIds = String(query.ids).split(',').map(s => s.trim()).filter(Boolean);
      if (!rawIds.length || rawIds.length > 500) throw new AppError(400, '指定视频数量需在 1–500 之间');
      const ids = [...new Set(rawIds.map(id => requireId(id)))];
      where += ` AND v.id IN (${ids.map(() => '?').join(',')})`;
      values.push(...ids);
    } else if (scope === 'ungrouped') {
      where += ' AND v.groupId IS NULL';
    } else if (scope === 'current') {
      where = appendVideoFilters(where, values, query, { prefix: 'v.', tagsTable: 'v', validateGroupId: true });
    }

    const orderSql = {
      newest: 'v.createdAt DESC, v.id',
      oldest: 'v.createdAt ASC, v.id',
      duration: 'COALESCE(v.duration, 0) DESC, v.createdAt DESC, v.id',
      size: 'v.size DESC, v.createdAt DESC, v.id',
      similar: 'v.createdAt DESC, v.id'
    }[sort];

    const rows = db.prepare(`SELECT v.*, f.source AS fpSource, f.mtime AS fpMtime, f.coverVersion AS fpCoverVersion,
      f.hashes AS fpHashes, f.histogram AS fpHistogram, f.flat AS fpFlat
      FROM videos v LEFT JOIN video_fingerprints f ON f.videoId = v.id
      WHERE ${where} ORDER BY ${orderSql}`).all(...values);

    let indexed = 0;
    const records = rows.map(row => {
      const fp = rowFp(row);
      if (fp && fp.hashes.length > 0) indexed++;
      return {
        video: mapVideo(row, fp),
        fp: fp ? { id: row.id, width: row.width, height: row.height, ...fp } : { id: row.id, width: row.width, height: row.height, hashes: [], histogram: [], flat: true }
      };
    });

    let items;
    if (sort === 'similar') {
      const byId = new Map(records.map(r => [r.video.id, r.video]));
      const ordered = orderBySimilarity(records.map(r => r.fp), 'loose');
      items = ordered.map(entry => byId.get(entry.id));
    } else {
      items = records.map(r => r.video);
    }

    const ungrouped = db.prepare("SELECT COUNT(*) AS n FROM videos WHERE state='ready' AND groupId IS NULL").get().n;
    return { items, total: items.length, indexed, ungrouped };
  }

  function clusters(query = {}) {
    const scope = query.scope || 'ungrouped';
    if (!VALID_SCOPES.has(scope)) throw new AppError(400, '聚类范围不正确');
    const preset = query.preset || 'standard';
    if (!VALID_PRESETS.has(preset)) throw new AppError(400, '相似度挡位不正确');

    const rows = loadScopedRows(scope);
    const byId = new Map();
    const indexedItems = [];
    let unindexed = 0;

    for (const row of rows) {
      const fp = rowFp(row);
      if (!fp || fp.hashes.length === 0) {
        unindexed++;
        continue;
      }
      byId.set(row.id, mapVideo(row, fp));
      indexedItems.push({ id: row.id, width: row.width, height: row.height, ...fp });
    }

    const grouped = clusterVideos(indexedItems, preset);
    const hydrated = grouped.clusters.map(cluster => ({
      id: cluster.id,
      seedId: cluster.seedId,
      count: cluster.count,
      avgScore: cluster.avgScore,
      members: cluster.members.map(m => ({
        ...byId.get(m.item.id),
        similarity: m.similarity,
        reason: m.reason,
        isSeed: m.isSeed
      }))
    }));

    return {
      scope,
      preset,
      total: rows.length,
      indexed: indexedItems.length,
      unindexed,
      clusteredCount: grouped.clusteredCount,
      clusterCount: hydrated.length,
      clusters: hydrated
    };
  }

  function similarTo(videoId, query = {}) {
    requireId(videoId);
    const scope = query.scope || 'ungrouped';
    if (!VALID_SCOPES.has(scope)) throw new AppError(400, '范围不正确');
    const preset = query.preset || 'standard';
    if (!VALID_PRESETS.has(preset)) throw new AppError(400, '相似度挡位不正确');
    const limit = Math.min(48, Math.max(1, Math.floor(Number(query.limit) || 24)));

    const targetRow = db.prepare(`SELECT v.*, f.source AS fpSource, f.mtime AS fpMtime, f.coverVersion AS fpCoverVersion,
      f.hashes AS fpHashes, f.histogram AS fpHistogram, f.flat AS fpFlat
      FROM videos v LEFT JOIN video_fingerprints f ON f.videoId = v.id
      WHERE v.id=?`).get(videoId);
    if (!targetRow) throw new AppError(404, '视频不存在');
    if (targetRow.state !== 'ready') throw new AppError(409, '视频尚未就绪');

    const targetFp = rowFp(targetRow);
    if (!targetFp || targetFp.flat || !targetFp.hashes.length) {
      return { videoId, hasFingerprint: Boolean(targetFp && targetFp.hashes.length), items: [] };
    }
    const targetInput = { id: targetRow.id, width: targetRow.width, height: targetRow.height, ...targetFp };

    const rows = loadScopedRows(scope);
    const matches = [];
    for (const row of rows) {
      if (row.id === videoId) continue;
      const fp = rowFp(row);
      if (!fp || fp.flat || !fp.hashes.length) continue;
      const cmp = compareFingerprints(targetInput, { id: row.id, width: row.width, height: row.height, ...fp }, preset);
      if (!cmp.matched) continue;
      matches.push({
        ...mapVideo(row, fp),
        score: cmp.score,
        reason: cmp.reason,
        minDist: cmp.minDist,
        histSim: cmp.histSim
      });
    }

    matches.sort((a, b) => b.score - a.score || a.minDist - b.minDist || b.createdAt - a.createdAt);
    return { videoId, hasFingerprint: true, items: matches.slice(0, limit) };
  }

  function assign(body = {}) {
    if (!body || typeof body !== 'object') throw new AppError(400, '请求格式不正确');
    if (!Array.isArray(body.ids) || body.ids.length < 1 || body.ids.length > 500) {
      throw new AppError(400, '请选择 1–500 个视频');
    }
    const unique = [...new Set(body.ids.map(id => requireId(id)))];
    const hasGroupChange = body.groupId !== undefined;
    let nextGroupId = null;
    if (hasGroupChange) {
      if (body.groupId !== null && body.groupId !== '') {
        nextGroupId = requireId(body.groupId);
        if (!db.prepare('SELECT id FROM groups WHERE id=?').get(nextGroupId)) {
          throw new AppError(400, '目标分组不存在');
        }
      }
    }
    const incomingTags = body.addTags === undefined ? [] : normalizeTags(body.addTags);
    if (!hasGroupChange && incomingTags.length === 0) {
      throw new AppError(400, '请指定目标分组或至少一个标签');
    }

    return transaction(db, () => {
      const previous = [];
      const prepared = [];
      for (const id of unique) {
        const row = db.prepare('SELECT id, state, groupId, tags FROM videos WHERE id=?').get(id);
        if (!row) throw new AppError(404, '视频不存在');
        if (row.state !== 'ready') throw new AppError(409, '视频暂不可修改');
        const currentTags = JSON.parse(row.tags || '[]');
        const nextTags = incomingTags.length > 0 ? mergeTags(currentTags, incomingTags) : currentTags;
        previous.push({ id: row.id, groupId: row.groupId, tags: currentTags });
        prepared.push({ id: row.id, nextTags });
      }

      const updateGroupAndTags = db.prepare('UPDATE videos SET groupId=?, groupRevision=groupRevision+1, tags=? WHERE id=?');
      const updateGroupOnly = db.prepare('UPDATE videos SET groupId=?, groupRevision=groupRevision+1 WHERE id=?');
      const updateTagsOnly = db.prepare('UPDATE videos SET tags=? WHERE id=?');

      for (const item of prepared) {
        if (hasGroupChange && incomingTags.length > 0) {
          updateGroupAndTags.run(nextGroupId, JSON.stringify(item.nextTags), item.id);
        } else if (hasGroupChange) {
          updateGroupOnly.run(nextGroupId, item.id);
        } else {
          updateTagsOnly.run(JSON.stringify(item.nextTags), item.id);
        }
      }

      return {
        ok: true,
        updated: prepared.length,
        groupId: hasGroupChange ? nextGroupId : undefined,
        addTags: incomingTags,
        previous
      };
    });
  }

  function restore(entries) {
    if (!Array.isArray(entries) || entries.length < 1 || entries.length > 500) {
      throw new AppError(400, '撤销条目需为 1–500 条');
    }
    const normalized = entries.map(entry => {
      if (!entry || typeof entry !== 'object') throw new AppError(400, '撤销条目格式不正确');
      const id = requireId(entry.id);
      const hasGroup = entry.groupId !== undefined;
      const groupId = entry.groupId === null || entry.groupId === '' ? null : entry.groupId === undefined ? undefined : requireId(entry.groupId);
      const hasTags = entry.tags !== undefined;
      const tags = hasTags ? normalizeTags(entry.tags) : undefined;
      if (!hasGroup && !hasTags) throw new AppError(400, '撤销条目缺少还原字段');
      return { id, groupId, tags };
    });

    return transaction(db, () => {
      const validGroups = new Set(db.prepare('SELECT id FROM groups').all().map(g => g.id));
      let restored = 0;
      let skipped = 0;

      for (const entry of normalized) {
        const row = db.prepare('SELECT id, state, groupId, tags FROM videos WHERE id=?').get(entry.id);
        if (!row || row.state !== 'ready') {
          skipped++;
          continue;
        }
        let changed = false;
        let nextGroup = row.groupId;
        let groupChanged = false;
        let groupBlocked = false;

        if (entry.groupId !== undefined) {
          if (entry.groupId !== null && !validGroups.has(entry.groupId)) {
            groupBlocked = true;
          } else {
            nextGroup = entry.groupId;
            groupChanged = nextGroup !== row.groupId;
            changed = true;
          }
        }

        const nextTagsJson = entry.tags !== undefined ? JSON.stringify(entry.tags) : row.tags;
        if (entry.tags !== undefined) changed = true;

        if (!changed || (groupBlocked && entry.tags === undefined)) {
          skipped++;
          continue;
        }

        if (groupBlocked) {
          db.prepare('UPDATE videos SET tags=? WHERE id=?').run(nextTagsJson, row.id);
          skipped++;
        } else if (entry.groupId !== undefined) {
          db.prepare('UPDATE videos SET groupId=?, groupRevision=groupRevision+?, tags=? WHERE id=?')
            .run(nextGroup, groupChanged ? 1 : 0, nextTagsJson, row.id);
          restored++;
        } else {
          db.prepare('UPDATE videos SET tags=? WHERE id=?').run(nextTagsJson, row.id);
          restored++;
        }
      }

      return { ok: true, restored, skipped };
    });
  }

  async function checkUploadVisualDuplicates(videoId, { limit = 3 } = {}) {
    try {
      if (closed) return [];
      const row = db.prepare('SELECT * FROM videos WHERE id=?').get(requireId(videoId));
      if (!row || row.state !== 'ready' || row.size < 1024) return [];

      const ff = await getFfmpegInfo();
      if (!ff.available || closed) return [];

      if (!(row.duration > 0) || !(row.width > 0) || !(row.height > 0)) {
        const fpInfo = await getFfprobeInfo();
        if (fpInfo.available && !closed) {
          const probed = await probeMediaBasic(fpInfo.bin, videoPath(videoId));
          if (probed && (probed.duration || (probed.width && probed.height))) {
            const wArg = probed.width && probed.height ? probed.width : null;
            const hArg = probed.width && probed.height ? probed.height : null;
            db.prepare("UPDATE videos SET duration=COALESCE(duration,?), width=COALESCE(width,?), height=COALESCE(height,?) WHERE id=? AND state='ready'")
              .run(probed.duration, wArg, hArg, videoId);
            if (!(row.duration > 0) && probed.duration) row.duration = probed.duration;
            if (!(row.width > 0) && !(row.height > 0) && wArg && hArg) {
              row.width = wArg;
              row.height = hArg;
            }
          }
        }
      }

      const ok = await extractWithFfmpeg(ff.bin, row);
      if (!ok || closed) return [];

      const savedFpRow = db.prepare('SELECT source, mtime, coverVersion, hashes, histogram, flat FROM video_fingerprints WHERE videoId=?').get(videoId);
      const targetFp = parseRowFingerprint(savedFpRow);
      if (!targetFp || targetFp.flat || !targetFp.hashes.length) return [];

      const targetInput = {
        id: row.id,
        duration: row.duration,
        width: row.width,
        height: row.height,
        ...targetFp
      };

      const candidates = db.prepare(`SELECT v.id, v.title, v.originalName, v.size, v.duration, v.width, v.height,
          v.groupId, g.name AS groupName, v.coverType, v.coverVersion, v.createdAt,
          f.source AS fpSource, f.mtime AS fpMtime, f.coverVersion AS fpCoverVersion,
          f.hashes AS fpHashes, f.histogram AS fpHistogram, f.flat AS fpFlat
        FROM videos v
        JOIN video_fingerprints f ON f.videoId = v.id
        LEFT JOIN groups g ON g.id = v.groupId
        WHERE v.state='ready' AND v.id != ? AND f.flat = 0`).all(videoId);

      const dismissed = new Set(
        db.prepare('SELECT pairKey FROM video_duplicate_dismissals WHERE idA=? OR idB=?').all(videoId, videoId).map(r => r.pairKey)
      );
      const matches = [];
      for (const cand of candidates) {
        if (dismissed.has(duplicatePairKey(videoId, cand.id))) continue;
        const fp = rowFp(cand);
        if (!fp || fp.flat || !fp.hashes.length) continue;
        const cmp = compareDuplicateCandidates(targetInput, {
          id: cand.id,
          duration: cand.duration,
          width: cand.width,
          height: cand.height,
          ...fp
        });
        if (!cmp.matched) continue;
        matches.push({
          id: cand.id,
          title: cand.title,
          originalName: cand.originalName,
          size: cand.size,
          duration: cand.duration,
          width: cand.width,
          height: cand.height,
          groupId: cand.groupId,
          groupName: cand.groupName || null,
          coverType: cand.coverType,
          coverVersion: cand.coverVersion,
          createdAt: cand.createdAt,
          score: cmp.score,
          confidence: cmp.confidence,
          avgDist: cmp.avgDist
        });
      }

      matches.sort((a, b) =>
        (b.confidence === 'high') - (a.confidence === 'high')
        || b.score - a.score
        || a.avgDist - b.avgDist
        || b.createdAt - a.createdAt
      );
      return matches.slice(0, limit).map(({ avgDist: _avgDist, ...rest }) => rest);
    } catch {
      return [];
    }
  }

  function duplicates(query = {}) {
    const scope = query.scope || 'all';
    if (!VALID_SCOPES.has(scope)) throw new AppError(400, '排重范围不正确');
    const sensitivity = query.sensitivity || 'standard';
    if (!VALID_DUP_SENSITIVITY.has(sensitivity)) throw new AppError(400, '识别严格度不正确');

    const where = scope === 'ungrouped' ? "v.state='ready' AND v.groupId IS NULL" : "v.state='ready'";
    const rows = db.prepare(`SELECT v.*, g.name AS groupName, f.source AS fpSource, f.mtime AS fpMtime,
      f.coverVersion AS fpCoverVersion, f.hashes AS fpHashes, f.histogram AS fpHistogram, f.flat AS fpFlat
      FROM videos v
      LEFT JOIN groups g ON g.id = v.groupId
      LEFT JOIN video_fingerprints f ON f.videoId = v.id
      WHERE ${where} ORDER BY v.createdAt DESC, v.id`).all();

    const dismissedPairs = new Set(db.prepare('SELECT pairKey FROM video_duplicate_dismissals').all().map(r => r.pairKey));
    const byId = new Map();
    const indexedItems = [];
    let unindexed = 0;

    for (const row of rows) {
      const fp = rowFp(row);
      if (!fp || fp.flat || !fp.hashes.length) {
        unindexed++;
        continue;
      }
      byId.set(row.id, { ...mapVideo(row, fp), groupName: row.groupName || null });
      indexedItems.push({
        id: row.id,
        duration: row.duration,
        width: row.width,
        height: row.height,
        size: row.size,
        favorite: Boolean(row.favorite),
        createdAt: row.createdAt,
        ...fp
      });
    }

    const grouped = clusterDuplicates(indexedItems, { sensitivity, dismissedPairs });
    const hydrated = grouped.groups.map(group => ({
      id: group.id,
      count: group.count,
      maxScore: group.maxScore,
      confidence: group.confidence,
      reclaimableBytes: group.reclaimableBytes,
      members: group.members.map(m => ({
        ...byId.get(m.item.id),
        similarity: m.similarity,
        confidence: m.confidence,
        recommendedKeep: m.recommendedKeep
      }))
    }));

    return {
      scope,
      sensitivity,
      total: rows.length,
      indexed: indexedItems.length,
      unindexed,
      groupCount: hydrated.length,
      duplicateVideoCount: grouped.duplicateVideoCount,
      reclaimableBytes: grouped.reclaimableBytes,
      dismissedCount: dismissedPairs.size,
      groups: hydrated
    };
  }

  function dismissDuplicateGroup(ids) {
    if (!Array.isArray(ids) || ids.length < 2 || ids.length > 50) {
      throw new AppError(400, '请选择 2–50 个视频以忽略重复');
    }
    const unique = [...new Set(ids.map(id => requireId(id)))];
    if (unique.length < 2) throw new AppError(400, '至少需要 2 个不同视频');
    const now = Date.now();
    const insert = db.prepare('INSERT OR IGNORE INTO video_duplicate_dismissals (pairKey, idA, idB, createdAt) VALUES (?, ?, ?, ?)');
    let count = 0;
    transaction(db, () => {
      for (let i = 0; i < unique.length; i++) {
        for (let j = i + 1; j < unique.length; j++) {
          const [a, b] = unique[i] < unique[j] ? [unique[i], unique[j]] : [unique[j], unique[i]];
          insert.run(`${a}:${b}`, a, b, now);
          count++;
        }
      }
    });
    return { ok: true, dismissedPairs: count };
  }

  function resetDismissedDuplicates() {
    const info = db.prepare('DELETE FROM video_duplicate_dismissals').run();
    return { ok: true, cleared: info.changes };
  }

  function deleteFingerprint(videoId) {
    try {
      requireId(videoId);
      db.prepare('DELETE FROM video_fingerprints WHERE videoId=?').run(videoId);
      db.prepare('DELETE FROM video_duplicate_dismissals WHERE idA=? OR idB=?').run(videoId, videoId);
    } catch {}
  }

  function close() {
    closed = true;
    cancelScan();
  }

  return {
    getStatus,
    startScan,
    cancelScan,
    saveClientFingerprints,
    queue,
    clusters,
    duplicates,
    dismissDuplicateGroup,
    resetDismissedDuplicates,
    similarTo,
    checkUploadVisualDuplicates,
    assign,
    restore,
    deleteFingerprint,
    close
  };
}

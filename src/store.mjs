import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync, existsSync, statSync, rmSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { AppError, requireId, text } from './errors.mjs';
import { createClassification } from './classification.mjs';
import { createImages } from './images.mjs';
import { createTriage } from './triage.mjs';
import { appendVideoFilters, ensureColumns, mergeTags, normalizeTags, resolveCachedHash, transaction } from './db.mjs';
import { hashFileSync } from './media.mjs';

const tagsOf = (tags = []) => normalizeTags(tags, { caseInsensitive: false });
function number(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER) throw new AppError(400, `${name}格式不正确`);
  return value;
}

export function openStore(dataDir, options = {}) {
  const root = resolve(dataDir);
  for (const dir of ['', 'videos', 'covers', 'temp']) mkdirSync(join(root, dir), { recursive: true });
  const db = new DatabaseSync(join(root, 'library.sqlite'), { timeout: 5000 });
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA cache_size=-8000; PRAGMA journal_size_limit=16777216;
    CREATE TABLE IF NOT EXISTS groups (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, createdAt INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS videos (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, originalName TEXT NOT NULL,
      tags TEXT NOT NULL DEFAULT '[]', groupId TEXT REFERENCES groups(id) ON DELETE SET NULL,
      state TEXT NOT NULL CHECK(state IN ('uploading','ready','deleting')), expectedSize INTEGER NOT NULL,
      size INTEGER NOT NULL DEFAULT 0, duration REAL, progress REAL NOT NULL DEFAULT 0,
      favorite INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL, lastViewedAt INTEGER,
      coverType TEXT, coverVersion INTEGER NOT NULL DEFAULT 0, groupRevision INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS videos_state_group ON videos(state, groupId);
    CREATE INDEX IF NOT EXISTS videos_viewed ON videos(lastViewedAt);
    CREATE TABLE IF NOT EXISTS video_compressions (id TEXT PRIMARY KEY, outputHash TEXT NOT NULL, runId TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS video_original_hashes (
      videoId TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
      originalHash TEXT NOT NULL,
      originalSize INTEGER NOT NULL,
      compressedHash TEXT NOT NULL,
      compressedAt INTEGER NOT NULL,
      PRIMARY KEY (videoId, originalHash)
    );
    CREATE INDEX IF NOT EXISTS video_original_hashes_lookup ON video_original_hashes(originalHash, originalSize);
    CREATE TABLE IF NOT EXISTS video_compression_skips (
      videoId TEXT PRIMARY KEY REFERENCES videos(id) ON DELETE CASCADE,
      contentHash TEXT,
      reason TEXT NOT NULL DEFAULT '',
      skippedAt INTEGER NOT NULL
    );`);
  ensureColumns(db, 'videos', [
    ['groupRevision', 'INTEGER NOT NULL DEFAULT 0'],
    ['contentHash', 'TEXT'],
    ['hashMtime', 'REAL'],
    ['width', 'INTEGER'],
    ['height', 'INTEGER'],
  ]);
  const videoPath = id => join(root, 'videos', requireId(id));
  const tempPath = id => join(root, 'temp', `${requireId(id)}.part`);
  const coverPath = id => join(root, 'covers', requireId(id));
  const classification=createClassification(db, { videoPath, ffprobe: options.ffprobe });
  const images=createImages(db,root);
  const triage = createTriage(db, { root, videoPath, coverPath, ffmpeg: options.ffmpeg, ffprobe: options.ffprobe });
  let closed = false;
  const raw = id => db.prepare('SELECT * FROM videos WHERE id=?').get(requireId(id));
  const ensure = id => { const row = raw(id); if (!row) throw new AppError(404, '视频不存在'); return row; };
  // 上传中断后已经落盘多少字节：客户端据此断点续传，不必从头再传（手机在 Wi-Fi 上断线很常见）
  const receivedBytes = id => {
    try {
      if (raw(id)?.state !== 'uploading') return 0;
      return existsSync(tempPath(id)) ? statSync(tempPath(id)).size : 0;
    } catch { return 0; }
  };
  const map = row => row && ({
    ...row,
    tags: JSON.parse(row.tags),
    favorite: Boolean(row.favorite),
    missing: row.state === 'ready' && !existsSync(videoPath(row.id)),
    receivedBytes: receivedBytes(row.id)
  });
  function checkGroup(id) {
    if (id !== null && !db.prepare('SELECT id FROM groups WHERE id=?').get(id)) throw new AppError(400, '分组不存在');
    return id;
  }
  function finishDelete(id) {
    rmSync(videoPath(id), { force: true });
    rmSync(tempPath(id), { force: true });
    rmSync(coverPath(id), { force: true });
    rmSync(join(root, 'temp', `${id}.cover`), { force: true });
    triage.deleteFingerprint(id);
    classification.deleteMetadata(id);
    db.prepare('DELETE FROM video_compression_skips WHERE videoId=?').run(id);
    db.prepare('DELETE FROM video_original_hashes WHERE videoId=?').run(id);
    db.prepare('DELETE FROM video_compressions WHERE id=?').run(id);
    db.prepare('DELETE FROM videos WHERE id=?').run(id);
  }
  function resolveHash(row) {
    return resolveCachedHash(db, 'videos', videoPath(row.id), row);
  }
  function findDuplicate(contentHash, exceptId, expectedSize) {
    const sql = expectedSize === undefined
      ? "SELECT id,contentHash,hashMtime FROM videos WHERE state='ready' AND id!=?"
      : "SELECT id,contentHash,hashMtime FROM videos WHERE state='ready' AND size=? AND id!=?";
    const rows = expectedSize === undefined ? db.prepare(sql).all(exceptId) : db.prepare(sql).all(expectedSize, exceptId);
    for (const row of rows)
      if (resolveHash(row) === contentHash) return row;
    const origSql = expectedSize === undefined
      ? "SELECT v.id FROM video_original_hashes h JOIN videos v ON v.id=h.videoId WHERE h.originalHash=? AND v.state='ready' AND v.id!=? LIMIT 1"
      : "SELECT v.id FROM video_original_hashes h JOIN videos v ON v.id=h.videoId WHERE h.originalHash=? AND h.originalSize=? AND v.state='ready' AND v.id!=? LIMIT 1";
    const match = expectedSize === undefined
      ? db.prepare(origSql).get(contentHash, exceptId)
      : db.prepare(origSql).get(contentHash, expectedSize, exceptId);
    if (match && existsSync(videoPath(match.id))) return match;
    return null;
  }
  function completeUpload(id, contentHash, dedupe = true) {
    const row = ensure(id);
    if (row.state !== 'uploading') throw new AppError(409, '此视频已上传或正在删除');
    const stat = statSync(videoPath(id));
    if (stat.size !== row.expectedSize) throw new AppError(400, '上传不完整，请重试');
    if (contentHash && dedupe) {
      const duplicate = findDuplicate(contentHash, id, stat.size);
      if (duplicate) { finishDelete(id); return { duplicate: true, existing: map(raw(duplicate.id)) }; }
    }
    const classificationWarning = transaction(db, () => {
      db.prepare("UPDATE videos SET state='ready',size=?,contentHash=?,hashMtime=? WHERE id=?").run(stat.size, contentHash ?? null, contentHash ? stat.mtimeMs : null, id);
      return classification.onUpload(id);
    });
    return { ...map(raw(id)), ...(classificationWarning?{classificationWarning}:{}) };
  }
  function recover() {
    const warnings = [];
    for (const row of db.prepare("SELECT * FROM videos WHERE state != 'ready'").all()) {
      try {
        if (row.state === 'uploading' && existsSync(videoPath(row.id)) && statSync(videoPath(row.id)).size === row.expectedSize) {
          const recovered=completeUpload(row.id, hashFileSync(videoPath(row.id)), false);
          if(recovered.classificationWarning)warnings.push({id:row.id,kind:'classification',message:recovered.classificationWarning});
        }
        else finishDelete(row.id);
      } catch (error) { warnings.push({ id: row.id, message: error.message }); }
    }
    for (const file of readdirSync(join(root, 'temp'))) {
      try { rmSync(join(root, 'temp', file), { force: true }); } catch (error) { warnings.push({ message: error.message }); }
    }
    return warnings;
  }
  const store = {
    root, videoPath, tempPath, coverPath, recover, classification, images, triage,
    getVideo: id => map(ensure(id)),
    beginVideo(meta) {
      const originalName = text(meta.originalName, '文件名', 500);
      if (!originalName) throw new AppError(400, '文件名不能为空');
      const title = text(meta.title, '标题', 200, originalName.replace(/\.[^.]+$/, '').slice(0, 200));
      if (!title) throw new AppError(400, '标题不能为空');
      const expectedSize = number(meta.expectedSize, '文件大小');
      if (!Number.isSafeInteger(expectedSize)) throw new AppError(400, '文件大小不正确');
      const id = randomUUID();
      db.prepare('INSERT INTO videos(id,title,originalName,tags,groupId,state,expectedSize,createdAt) VALUES(?,?,?,?,?,?,?,?)')
        .run(id, title, originalName, JSON.stringify(tagsOf(meta.tags)), checkGroup(meta.groupId || null), 'uploading', expectedSize, Date.now());
      return map(raw(id));
    },
    completeUpload,
    abandonUpload(id) {
      const row = raw(id);
      if (!row || row.state !== 'uploading') return;
      finishDelete(id);
    },
    updateVideo(id, patch) {
      const row = ensure(id);
      if (row.state !== 'ready') throw new AppError(409, '视频尚未上传完成或正在删除');
      const title = text(patch.title, '标题', 200, row.title);
      if (!title) throw new AppError(400, '标题不能为空');
      const tags = patch.tags === undefined ? row.tags : JSON.stringify(tagsOf(patch.tags));
      const groupId = patch.groupId === undefined ? row.groupId : checkGroup(patch.groupId || null);
      const favorite = patch.favorite === undefined ? row.favorite : (typeof patch.favorite === 'boolean' ? Number(patch.favorite) : (() => { throw new AppError(400, '收藏状态不正确'); })());
      const duration = patch.duration === undefined ? row.duration : number(patch.duration, '时长');
      const progress = patch.progress === undefined ? row.progress : number(patch.progress, '播放进度');
      let width=row.width,height=row.height;
      if(patch.width!==undefined||patch.height!==undefined){
        if(![patch.width,patch.height].every(v=>Number.isSafeInteger(v)&&v>=1&&v<=100000))throw new AppError(400,'视频宽高须同时填写有效的正整数');
        width=patch.width;height=patch.height;
      }
      const lastViewedAt = patch.progress === undefined ? row.lastViewedAt : Date.now();
      db.prepare('UPDATE videos SET title=?,tags=?,groupId=?,favorite=?,duration=?,width=?,height=?,progress=?,lastViewedAt=?,groupRevision=groupRevision+? WHERE id=?')
        .run(title, tags, groupId, favorite, duration, width, height, duration > 0 ? Math.min(progress, duration) : progress, lastViewedAt, Number(patch.groupId!==undefined), id);
      return map(raw(id));
    },
    setCover(id, type) {
      const row = ensure(id);
      if (row.state !== 'ready') throw new AppError(409, '视频还未上传完成');
      db.prepare('UPDATE videos SET coverType=?,coverVersion=coverVersion+1 WHERE id=?').run(type, id);
      return map(raw(id));
    },
    deleteVideo(id) {
      ensure(id);
      db.prepare("UPDATE videos SET state='deleting' WHERE id=?").run(id);
      finishDelete(id);
    },
    deleteVideos(ids) {
      if (!Array.isArray(ids) || ids.length < 1 || ids.length > 48) throw new AppError(400, '请选择 1–48 个视频');
      ids = [...new Set(ids)];
      for (const id of ids) ensure(id);
      const failed = [];
      for (const id of ids) { try { store.deleteVideo(id); } catch { failed.push(id); } }
      return { deleted: ids.length - failed.length, failed: failed.map(id => ({ id, title: raw(id)?.title ?? id })) };
    },
    list(query = {}) {
      const values = [];
      const where = appendVideoFilters("state IN ('ready','deleting')", values, query);
      const total = db.prepare(`SELECT COUNT(*) AS n FROM videos WHERE ${where}`).get(...values).n;
      const page = Math.max(1, Math.floor(Number(query.page) || 1));
      const limit = Math.min(48, Math.max(1, Math.floor(Number(query.limit) || 24)));
      const order = query.view === 'recent' ? 'lastViewedAt DESC' : ({ oldest: 'createdAt ASC', title: 'title COLLATE NOCASE ASC', duration: 'duration DESC', size: 'size DESC', random: 'RANDOM()' }[query.sort] || 'createdAt DESC');
      const items = db.prepare(`SELECT * FROM videos WHERE ${where} ORDER BY ${order},id LIMIT ? OFFSET ?`).all(...values, limit, (page - 1) * limit).map(map);
      return { items, total, page, pages: Math.ceil(total / limit), limit };
    },
    groups() {
      return db.prepare("SELECT g.*,COUNT(v.id) AS count FROM groups g LEFT JOIN videos v ON v.groupId=g.id AND v.state IN ('ready','deleting') GROUP BY g.id ORDER BY g.createdAt").all().map(g => ({ ...g }));
    },
    createGroup(value) {
      const name = text(value, '分组名称', 100);
      if (!name) throw new AppError(400, '分组名称不能为空');
      const id = randomUUID();
      try { db.prepare('INSERT INTO groups VALUES(?,?,?)').run(id, name, Date.now()); }
      catch (error) { if (error.code?.startsWith('ERR_SQLITE') && /UNIQUE/.test(error.message)) throw new AppError(409, '已有同名分组'); throw error; }
      return { id, name, count: 0 };
    },
    ensureGroups(names) {
      if (!Array.isArray(names) || names.length < 1 || names.length > 100) {
        throw new AppError(400, '分组名称列表须为 1–100 个');
      }
      const cleaned = [];
      const seen = new Set();
      for (const rawName of names) {
        const name = text(rawName, '分组名称', 100);
        if (!name) throw new AppError(400, '分组名称不能为空');
        const key = name.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        cleaned.push(name);
      }
      const result = [];
      const map = {};
      transaction(db, () => {
        const find = db.prepare('SELECT id, name FROM groups WHERE name=? COLLATE NOCASE');
        const insert = db.prepare('INSERT INTO groups VALUES(?,?,?)');
        let now = Date.now();
        for (const name of cleaned) {
          const existing = find.get(name);
          if (existing) {
            result.push({ id: existing.id, name: existing.name, created: false });
            map[existing.name.toLowerCase()] = existing.id;
            map[name.toLowerCase()] = existing.id;
          } else {
            const id = randomUUID();
            insert.run(id, name, now++);
            result.push({ id, name, created: true });
            map[name.toLowerCase()] = id;
          }
        }
      });
      return { groups: result, map };
    },
    renameGroup(id, value) {
      requireId(id);
      if (!db.prepare('SELECT id FROM groups WHERE id=?').get(id)) throw new AppError(404, '分组不存在');
      const name = text(value, '分组名称', 100);
      if (!name) throw new AppError(400, '分组名称不能为空');
      try { db.prepare('UPDATE groups SET name=? WHERE id=?').run(name, id); }
      catch (error) { if (/UNIQUE/.test(error.message)) throw new AppError(409, '已有同名分组'); throw error; }
      return { id, name };
    },
    deleteGroup(id) {
      requireId(id);
      transaction(db, () => {
        db.prepare('UPDATE videos SET groupRevision=groupRevision+1 WHERE groupId=?').run(id);
        if (!db.prepare('DELETE FROM groups WHERE id=?').run(id).changes) throw new AppError(404, '分组不存在');
      });
    },
    moveVideos(ids, groupId) {
      if (!Array.isArray(ids) || ids.length < 1 || ids.length > 48) throw new AppError(400, '请选择 1–48 个视频');
      checkGroup(groupId || null);
      for (const id of ids) { const row = ensure(id); if (row.state !== 'ready') throw new AppError(409, '视频暂不可移动'); }
      transaction(db, () => {
        for (const id of ids) db.prepare('UPDATE videos SET groupId=?,groupRevision=groupRevision+1 WHERE id=?').run(groupId || null, id);
      });
    },
    favoriteVideos(ids, favorite) {
      if (!Array.isArray(ids) || ids.length < 1 || ids.length > 48) throw new AppError(400, '请选择 1–48 个视频');
      if (typeof favorite !== 'boolean') throw new AppError(400, '收藏状态不正确');
      const unique = [...new Set(ids)];
      for (const id of unique) { const row = ensure(id); if (row.state !== 'ready') throw new AppError(409, '视频暂不可修改'); }
      transaction(db, () => {
        for (const id of unique) db.prepare('UPDATE videos SET favorite=? WHERE id=?').run(Number(favorite), id);
      });
      return { ok: true, updated: unique.length, favorite };
    },
    addTagsToVideos(ids, tags) {
      if (!Array.isArray(ids) || ids.length < 1 || ids.length > 48) throw new AppError(400, '请选择 1–48 个视频');
      const incoming = tagsOf(tags);
      if (!incoming.length) throw new AppError(400, '请至少输入一个标签');
      const unique = [...new Set(ids)];
      const rows = unique.map(id => { const row = ensure(id); if (row.state !== 'ready') throw new AppError(409, '视频暂不可修改'); return row; });
      transaction(db, () => {
        for (const row of rows) {
          const merged = mergeTags(JSON.parse(row.tags), incoming);
          db.prepare('UPDATE videos SET tags=? WHERE id=?').run(JSON.stringify(merged), row.id);
        }
      });
      return { ok: true, updated: unique.length, tags: incoming };
    },
    stats() {
      const result = db.prepare("SELECT COUNT(*) AS total,COALESCE(SUM(size),0) AS bytes,COALESCE(SUM(duration),0) AS duration,SUM(favorite) AS favorites,SUM(groupId IS NULL) AS ungrouped FROM videos WHERE state IN ('ready','deleting')").get();
      return { ...result, favorites: result.favorites || 0, ungrouped: result.ungrouped || 0 };
    },
    // 已有标签清单，供编辑视频时点选。只做去重计数，不读取标题、文件名等资料。
    tags() {
      return db.prepare(`SELECT value AS tag, COUNT(DISTINCT videos.id) AS count
        FROM videos, json_each(videos.tags)
        WHERE videos.state='ready' AND TRIM(value)<>''
        GROUP BY value COLLATE NOCASE
        ORDER BY count DESC, value COLLATE NOCASE ASC`).all().map(row => ({
          tag: String(row.tag).trim(),
          count: Number(row.count) || 0
        }));
    },
    isCompressed(id, contentHash) {
      if (!contentHash) return false;
      const row = db.prepare('SELECT outputHash FROM video_compressions WHERE id=?').get(requireId(id));
      return Boolean(row && row.outputHash === contentHash);
    },
    isCompressionSkipped(id, contentHash) {
      const row = db.prepare('SELECT contentHash FROM video_compression_skips WHERE videoId=?').get(requireId(id));
      return Boolean(row && (!row.contentHash || (contentHash && row.contentHash === contentHash)));
    },
    markCompressionSkipped(id, contentHash, reason = '') {
      requireId(id);
      db.prepare('INSERT OR REPLACE INTO video_compression_skips (videoId, contentHash, reason, skippedAt) VALUES (?,?,?,?)')
        .run(id, contentHash || null, String(reason || ''), Date.now());
    },
    listCompressionCandidates(minBytes = 20 * 1024 * 1024) {
      return db.prepare(`SELECT v.id, v.title, v.originalName, v.size, v.contentHash
        FROM videos v
        LEFT JOIN video_compressions vc ON vc.id = v.id
        LEFT JOIN video_compression_skips vs ON vs.videoId = v.id
        WHERE v.state = 'ready' AND v.size >= ?
          AND (vc.outputHash IS NULL OR v.contentHash IS NULL OR vc.outputHash != v.contentHash)
          AND (vs.videoId IS NULL OR (vs.contentHash IS NOT NULL AND v.contentHash IS NOT NULL AND vs.contentHash != v.contentHash))
        ORDER BY v.size DESC`).all(minBytes).map(r => ({ ...r }));
    },
    applyCompressedVideo(id, { beforeHash, afterHash, size, mtimeMs, width, height, originalSize }) {
      requireId(id);
      db.exec('BEGIN IMMEDIATE');
      try {
        const row = raw(id);
        if (!row || row.state !== 'ready') { db.exec('ROLLBACK'); return { ok: false, reason: '视频已删除或状态变化' }; }
        if (row.contentHash && beforeHash && row.contentHash !== beforeHash) { db.exec('ROLLBACK'); return { ok: false, reason: '视频内容已变化' }; }
        const w = width ?? row.width, h = height ?? row.height;
        db.prepare("UPDATE videos SET size=?,contentHash=?,hashMtime=?,width=?,height=? WHERE id=? AND state='ready'").run(size, afterHash, mtimeMs, w, h, id);
        db.prepare("UPDATE video_fingerprints SET mtime=? WHERE videoId=? AND source='ffmpeg'").run(mtimeMs, id);
        db.prepare('DELETE FROM video_compression_skips WHERE videoId=?').run(id);
        db.prepare('INSERT OR REPLACE INTO video_compressions (id, outputHash, runId) VALUES (?,?,?)').run(id, afterHash, 'auto');
        if (beforeHash) {
          db.prepare('INSERT OR REPLACE INTO video_original_hashes (videoId, originalHash, originalSize, compressedHash, compressedAt) VALUES (?,?,?,?,?)')
            .run(id, beforeHash, originalSize ?? row.size, afterHash, Date.now());
        }
        db.exec('COMMIT');
        return { ok: true, row: map(raw(id)) };
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    close() { if (!closed) { triage.close(); classification.close(); try { db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch {} db.close(); closed = true; } }
  };
  store.warnings = recover();
  return store;
}

import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { extname } from 'node:path';
import { promisify } from 'node:util';
import { AppError, requireId, text } from './errors.mjs';
import { ensureColumns, transaction } from './db.mjs';
import { cancelScanJob, createScanJob, probeMediaBinary, snapshotScanJob } from './ffmpeg-bin.mjs';

const execFileAsync = promisify(execFile);
const TTL = 10 * 60 * 1000;
const columns = 'id,title,originalName,tags,groupId,groupRevision,state,duration,width,height,size';
const VALID_FIELDS = new Set(['filename', 'title', 'tags', 'metadata', 'attributes']);
const VALID_MATCH_MODES = new Set(['any', 'all', 'regex']);
const VALID_CONFLICT_MODES = new Set(['skip', 'first']);
const VALID_SCOPES = new Set(['ungrouped', 'all']);
const VALID_ORIENTATIONS = new Set(['', 'portrait', 'landscape']);
const EXT_RE = /^[a-z0-9]{1,12}$/;
const UNSAFE_NESTED_QUANTIFIER_RE = /\(\s*[^)]*([+*]|\{\d+,?\d*\})[^)]*\)\s*([+*?]|\{\d+,?\d*\})/;
const UNSAFE_CHAINED_QUANTIFIER_RE = /([+*]|\{\d+,?\d*\})\s*([+*]|\{\d+,?\d*\})/;

const fingerprint = row => createHash('sha256').update(JSON.stringify([row.id, row.title, row.originalName, row.tags, row.groupId, row.groupRevision, row.state])).digest('hex');

function defaultConditions() {
  return {
    orientation: '',
    minDuration: null,
    maxDuration: null,
    minSizeMb: null,
    maxSizeMb: null,
    minShortSide: null,
    maxShortSide: null,
    extensions: []
  };
}

function compileSafeRegex(pattern) {
  if (UNSAFE_NESTED_QUANTIFIER_RE.test(pattern) || UNSAFE_CHAINED_QUANTIFIER_RE.test(pattern)) {
    throw new AppError(400, '正则表达式过于复杂，可能影响性能');
  }
  try {
    return new RegExp(pattern, 'i');
  } catch {
    throw new AppError(400, '正则表达式语法不正确');
  }
}

function parseOptionalNumber(val, label, { integer = false, min = 0 } = {}) {
  if (val === undefined || val === null || val === '') return null;
  if (typeof val !== 'number' || !Number.isFinite(val) || val < min) {
    throw new AppError(400, `${label}格式不正确`);
  }
  if (integer && !Number.isSafeInteger(val)) {
    throw new AppError(400, `${label}必须为有效整数`);
  }
  return val;
}

function normalizeConditions(raw = {}) {
  if (raw === undefined || raw === null) return defaultConditions();
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new AppError(400, '属性条件格式不正确');
  const orientation = raw.orientation === undefined || raw.orientation === null ? '' : String(raw.orientation);
  if (!VALID_ORIENTATIONS.has(orientation)) throw new AppError(400, '画面方向条件不正确');

  const minDuration = parseOptionalNumber(raw.minDuration, '最小时长');
  const maxDuration = parseOptionalNumber(raw.maxDuration, '最大时长');
  if (minDuration !== null && maxDuration !== null && maxDuration < minDuration) {
    throw new AppError(400, '最大时长不能小于最小时长');
  }

  const minSizeMb = parseOptionalNumber(raw.minSizeMb, '最小体积');
  const maxSizeMb = parseOptionalNumber(raw.maxSizeMb, '最大体积');
  if (minSizeMb !== null && maxSizeMb !== null && maxSizeMb < minSizeMb) {
    throw new AppError(400, '最大体积不能小于最小体积');
  }

  const minShortSide = parseOptionalNumber(raw.minShortSide, '最小短边像素', { integer: true, min: 1 });
  const maxShortSide = parseOptionalNumber(raw.maxShortSide, '最大短边像素', { integer: true, min: 1 });
  if (minShortSide !== null && maxShortSide !== null && maxShortSide < minShortSide) {
    throw new AppError(400, '最大短边像素不能小于最小短边像素');
  }

  let extensions = [];
  if (raw.extensions !== undefined && raw.extensions !== null) {
    if (!Array.isArray(raw.extensions) || raw.extensions.length > 10) {
      throw new AppError(400, '扩展名条件最多 10 个');
    }
    const seen = new Set();
    for (const entry of raw.extensions) {
      const cleaned = text(entry, '扩展名', 16).replace(/^\.+/, '').toLowerCase();
      if (!cleaned) continue;
      if (!EXT_RE.test(cleaned)) throw new AppError(400, `扩展名格式不正确：${cleaned}`);
      if (seen.has(cleaned)) continue;
      seen.add(cleaned);
      extensions.push(cleaned);
    }
  }

  return { orientation, minDuration, maxDuration, minSizeMb, maxSizeMb, minShortSide, maxShortSide, extensions };
}

function hasActiveCondition(cond) {
  return Boolean(
    cond.orientation ||
    cond.minDuration !== null ||
    cond.maxDuration !== null ||
    cond.minSizeMb !== null ||
    cond.maxSizeMb !== null ||
    cond.minShortSide !== null ||
    cond.maxShortSide !== null ||
    cond.extensions.length > 0
  );
}

function parseRuleOptions(raw) {
  const base = { matchMode: 'any', excludeKeywords: [], conditions: defaultConditions() };
  if (!raw || typeof raw !== 'string') return base;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return base;
    return {
      matchMode: VALID_MATCH_MODES.has(parsed.matchMode) ? parsed.matchMode : 'any',
      excludeKeywords: Array.isArray(parsed.excludeKeywords) ? parsed.excludeKeywords.filter(k => typeof k === 'string' && k) : [],
      conditions: { ...defaultConditions(), ...(parsed.conditions && typeof parsed.conditions === 'object' ? parsed.conditions : {}) }
    };
  } catch {
    return base;
  }
}

function lowercaseTags(tags) {
  const out = {};
  if (!tags || typeof tags !== 'object') return out;
  for (const [k, v] of Object.entries(tags)) {
    if (v === undefined || v === null) continue;
    out[String(k).toLowerCase()] = String(v).trim();
  }
  return out;
}

export function createClassification(db, { videoPath, ffprobe } = {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS classification_settings(id INTEGER PRIMARY KEY CHECK(id=1),version INTEGER NOT NULL DEFAULT 0,applyToNewUploads INTEGER NOT NULL DEFAULT 0,conflictMode TEXT NOT NULL DEFAULT 'skip');
    INSERT OR IGNORE INTO classification_settings(id) VALUES(1);
    CREATE TABLE IF NOT EXISTS classification_rules(id TEXT PRIMARY KEY,position INTEGER NOT NULL,field TEXT NOT NULL,keywords TEXT NOT NULL,groupId TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,enabled INTEGER NOT NULL,options TEXT NOT NULL DEFAULT '{}');
    CREATE TABLE IF NOT EXISTS classification_previews(token TEXT PRIMARY KEY,expiresAt INTEGER NOT NULL,signature TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS classification_preview_items(token TEXT NOT NULL REFERENCES classification_previews(token) ON DELETE CASCADE,videoId TEXT NOT NULL,fromGroup TEXT,toGroup TEXT NOT NULL,snapshot TEXT NOT NULL,revision INTEGER NOT NULL,PRIMARY KEY(token,videoId));
    CREATE TABLE IF NOT EXISTS classification_batches(id TEXT PRIMARY KEY,createdAt INTEGER NOT NULL,count INTEGER NOT NULL,undoneAt INTEGER);
    CREATE TABLE IF NOT EXISTS classification_batch_items(batchId TEXT NOT NULL REFERENCES classification_batches(id) ON DELETE CASCADE,videoId TEXT NOT NULL,fromGroup TEXT,toGroup TEXT NOT NULL,appliedRevision INTEGER NOT NULL,PRIMARY KEY(batchId,videoId));
    CREATE TABLE IF NOT EXISTS video_metadata(
      videoId TEXT PRIMARY KEY,
      mtime REAL NOT NULL DEFAULT 0,
      title TEXT NOT NULL DEFAULT '',
      comment TEXT NOT NULL DEFAULT '',
      artist TEXT NOT NULL DEFAULT '',
      album TEXT NOT NULL DEFAULT '',
      creationTime TEXT NOT NULL DEFAULT '',
      encoder TEXT NOT NULL DEFAULT '',
      rawText TEXT NOT NULL DEFAULT '',
      updatedAt INTEGER NOT NULL
    );`);

  ensureColumns(db, 'classification_settings', [['conflictMode', "TEXT NOT NULL DEFAULT 'skip'"]]);
  ensureColumns(db, 'classification_rules', [['options', "TEXT NOT NULL DEFAULT '{}'"]]);

  let closed = false;
  let activeMetaJob = null;
  let ffprobeProbePromise = null;

  function getFfprobeInfo() {
    if (!ffprobeProbePromise) ffprobeProbePromise = probeMediaBinary('ffprobe', ffprobe);
    return ffprobeProbePromise;
  }

  const groups = () => new Map(db.prepare('SELECT id,name FROM groups').all().map(g => [g.id, g.name]));

  function settings() {
    const row = db.prepare('SELECT * FROM classification_settings WHERE id=1').get();
    const conflictMode = VALID_CONFLICT_MODES.has(row.conflictMode) ? row.conflictMode : 'skip';
    return {
      version: row.version,
      applyToNewUploads: Boolean(row.applyToNewUploads),
      conflictMode,
      rules: db.prepare('SELECT * FROM classification_rules ORDER BY position').all().map(r => {
        const opts = parseRuleOptions(r.options);
        return {
          id: r.id,
          field: r.field,
          keywords: JSON.parse(r.keywords),
          groupId: r.groupId,
          enabled: Boolean(r.enabled),
          matchMode: opts.matchMode,
          excludeKeywords: opts.excludeKeywords,
          conditions: opts.conditions
        };
      })
    };
  }

  const signature = config => createHash('sha256').update(JSON.stringify(config)).digest('hex');

  function compile(config) {
    return config.rules.filter(r => r.enabled).map(r => ({
      ...r,
      lowerKeywords: r.keywords.map(k => k.toLowerCase()),
      lowerExcludes: (r.excludeKeywords || []).map(k => k.toLowerCase()),
      regexes: r.matchMode === 'regex' ? r.keywords.map(k => compileSafeRegex(k)) : [],
      conditions: { ...defaultConditions(), ...(r.conditions || {}) }
    }));
  }

  function matchesConditions(row, cond) {
    if (cond.orientation) {
      const w = Number(row.width), h = Number(row.height);
      if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return false;
      if (cond.orientation === 'portrait' && !(h > w)) return false;
      if (cond.orientation === 'landscape' && !(w >= h)) return false;
    }
    if (cond.minDuration !== null || cond.maxDuration !== null) {
      const dur = row.duration;
      if (dur === null || dur === undefined || !Number.isFinite(Number(dur))) return false;
      const d = Number(dur);
      if (cond.minDuration !== null && d < cond.minDuration) return false;
      if (cond.maxDuration !== null && d > cond.maxDuration) return false;
    }
    if (cond.minSizeMb !== null || cond.maxSizeMb !== null) {
      const mb = (Number(row.size) || 0) / (1024 * 1024);
      if (cond.minSizeMb !== null && mb < cond.minSizeMb) return false;
      if (cond.maxSizeMb !== null && mb > cond.maxSizeMb) return false;
    }
    if (cond.minShortSide !== null || cond.maxShortSide !== null) {
      const w = Number(row.width), h = Number(row.height);
      if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return false;
      const shortSide = Math.min(w, h);
      if (cond.minShortSide !== null && shortSide < cond.minShortSide) return false;
      if (cond.maxShortSide !== null && shortSide > cond.maxShortSide) return false;
    }
    if (cond.extensions.length > 0) {
      const ext = extname(row.originalName || '').replace(/^\./, '').toLowerCase();
      if (!ext || !cond.extensions.includes(ext)) return false;
    }
    return true;
  }

  function ruleMatches(row, rule, metaMap) {
    if (!matchesConditions(row, rule.conditions)) return false;
    if (rule.field === 'attributes') return true;

    let rawValues;
    if (rule.field === 'filename') rawValues = [row.originalName || ''];
    else if (rule.field === 'title') rawValues = [row.title || ''];
    else if (rule.field === 'tags') rawValues = JSON.parse(row.tags || '[]').map(t => String(t));
    else if (rule.field === 'metadata') rawValues = [metaMap?.get(row.id) || ''];
    else return false;

    const lowerValues = rawValues.map(v => v.toLowerCase());
    if (rule.lowerExcludes.length > 0 && rule.lowerExcludes.some(ex => lowerValues.some(v => v.includes(ex)))) {
      return false;
    }

    if (rule.matchMode === 'regex') {
      return rule.regexes.some(re => rawValues.some(v => re.test(v)));
    }
    if (rule.matchMode === 'all') {
      return rule.lowerKeywords.every(k => lowerValues.some(v => v.includes(k)));
    }
    return rule.lowerKeywords.some(k => lowerValues.some(v => v.includes(k)));
  }

  function matches(row, rules, conflictMode = 'skip', metaMap = null) {
    if (conflictMode === 'first') {
      for (const r of rules) {
        if (ruleMatches(row, r, metaMap)) return [r.groupId];
      }
      return [];
    }
    return [...new Set(rules.filter(r => ruleMatches(row, r, metaMap)).map(r => r.groupId))];
  }

  function loadMetaMap(rules, singleId = null) {
    if (!rules.some(r => r.field === 'metadata')) return null;
    const map = new Map();
    if (singleId) {
      const row = db.prepare('SELECT videoId, rawText FROM video_metadata WHERE videoId=?').get(singleId);
      if (row) map.set(row.videoId, row.rawText || '');
      return map;
    }
    for (const row of db.prepare('SELECT videoId, rawText FROM video_metadata').iterate()) {
      map.set(row.videoId, row.rawText || '');
    }
    return map;
  }

  function lastBatch() {
    const row = db.prepare('SELECT * FROM classification_batches WHERE undoneAt IS NULL ORDER BY rowid DESC LIMIT 1').get();
    return row ? { id: row.id, count: row.count, createdAt: row.createdAt } : null;
  }

  function fileMtime(id) {
    if (!videoPath) return null;
    try {
      return statSync(videoPath(id)).mtimeMs;
    } catch {
      return null;
    }
  }

  async function probeOneMetadata(bin, row) {
    if (!videoPath) return false;
    const file = videoPath(row.id);
    if (!existsSync(file)) return false;
    const mtime = fileMtime(row.id) ?? 0;
    try {
      const { stdout } = await execFileAsync(bin, [
        '-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file
      ], { maxBuffer: 4 * 1024 * 1024, timeout: 15000, windowsHide: true });
      const info = JSON.parse(stdout || '{}');
      const formatTags = lowercaseTags(info.format?.tags);
      const streams = Array.isArray(info.streams) ? info.streams : [];
      const videoStream = streams.find(s => s.codec_type === 'video');
      const streamTags = lowercaseTags(videoStream?.tags);

      const pick = (...keys) => {
        for (const key of keys) {
          if (formatTags[key]) return formatTags[key];
          if (streamTags[key]) return streamTags[key];
        }
        return '';
      };

      const metaTitle = pick('title');
      const comment = pick('comment', 'description', 'synopsis');
      const artist = pick('artist', 'author', 'album_artist');
      const album = pick('album');
      const creationTime = pick('creation_time', 'date');
      const encoder = pick('encoder', 'handler_name');
      const extraParts = new Set([metaTitle, comment, artist, album, creationTime, encoder]);
      for (const map of [formatTags, streamTags]) {
        for (const val of Object.values(map)) {
          if (val) extraParts.add(val);
        }
      }
      const rawText = [...extraParts].filter(Boolean).join('\n');

      if (closed) return false;
      db.prepare(`INSERT INTO video_metadata (videoId, mtime, title, comment, artist, album, creationTime, encoder, rawText, updatedAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(videoId) DO UPDATE SET
          mtime=excluded.mtime, title=excluded.title, comment=excluded.comment, artist=excluded.artist,
          album=excluded.album, creationTime=excluded.creationTime, encoder=excluded.encoder,
          rawText=excluded.rawText, updatedAt=excluded.updatedAt`)
        .run(row.id, mtime, metaTitle, comment, artist, album, creationTime, encoder, rawText, Date.now());

      const probedDur = Number(info.format?.duration) || Number(videoStream?.duration) || 0;
      const probedW = Number(videoStream?.width) || 0;
      const probedH = Number(videoStream?.height) || 0;
      const setDur = (row.duration === null || row.duration === undefined) && probedDur > 0;
      const setDims = (!row.width || !row.height) && Number.isSafeInteger(probedW) && Number.isSafeInteger(probedH) && probedW > 0 && probedH > 0;
      const sets = [];
      const vals = [];
      if (setDur) { sets.push('duration=?'); vals.push(probedDur); }
      if (setDims) { sets.push('width=?', 'height=?'); vals.push(probedW, probedH); }
      if (sets.length) {
        db.prepare(`UPDATE videos SET ${sets.join(', ')} WHERE id=? AND state='ready'`).run(...vals, row.id);
      }
      return true;
    } catch {
      return false;
    }
  }

  async function getMetadataStatus(scope = 'ungrouped') {
    if (!VALID_SCOPES.has(scope)) throw new AppError(400, '扫描范围不正确');
    const ff = await getFfprobeInfo();
    const where = scope === 'ungrouped' ? "v.state='ready' AND v.groupId IS NULL" : "v.state='ready'";
    const rows = db.prepare(`SELECT v.id, m.mtime AS metaMtime FROM videos v LEFT JOIN video_metadata m ON m.videoId=v.id WHERE ${where}`).all();
    let indexed = 0;
    let pending = 0;
    for (const row of rows) {
      const mtime = fileMtime(row.id);
      if (row.metaMtime !== null && row.metaMtime !== undefined && mtime !== null && row.metaMtime === mtime) indexed++;
      else pending++;
    }
    return { scope, total: rows.length, indexed, pending, ffprobeAvailable: ff.available, job: snapshotScanJob(activeMetaJob) };
  }

  async function startMetadataScan({ scope = 'ungrouped', force = false } = {}) {
    if (!VALID_SCOPES.has(scope)) throw new AppError(400, '扫描范围不正确');
    if (typeof force !== 'boolean') throw new AppError(400, '参数格式不正确');
    const ff = await getFfprobeInfo();
    if (!ff.available) throw new AppError(400, '未检测到本地 ffprobe，无法扫描容器内嵌元数据');
    if (activeMetaJob?.running) return getMetadataStatus(scope);

    const where = scope === 'ungrouped' ? "v.state='ready' AND v.groupId IS NULL" : "v.state='ready'";
    const rows = db.prepare(`SELECT v.id, v.duration, v.width, v.height, m.mtime AS metaMtime FROM videos v LEFT JOIN video_metadata m ON m.videoId=v.id WHERE ${where} ORDER BY v.createdAt DESC, v.id`).all();
    const pendingRows = rows.filter(row => {
      if (force) return true;
      const mtime = fileMtime(row.id);
      return !(row.metaMtime !== null && row.metaMtime !== undefined && mtime !== null && row.metaMtime === mtime);
    });

    activeMetaJob = createScanJob(scope, pendingRows, row => probeOneMetadata(ff.bin, row), () => closed);

    return getMetadataStatus(scope);
  }

  function cancelMetadataScan() {
    return cancelScanJob(activeMetaJob);
  }

  function deleteMetadata(videoId) {
    try {
      requireId(videoId);
      db.prepare('DELETE FROM video_metadata WHERE videoId=?').run(videoId);
    } catch {}
  }

  function close() {
    closed = true;
    cancelMetadataScan();
  }

  return {
    get() { return { ...settings(), lastBatch: lastBatch() }; },
    save(body) {
      if (!body || !Array.isArray(body.rules) || body.rules.length > 100 || typeof body.applyToNewUploads !== 'boolean') {
        throw new AppError(400, '规则设置不正确，最多100条');
      }
      const conflictMode = body.conflictMode === undefined ? 'skip' : body.conflictMode;
      if (!VALID_CONFLICT_MODES.has(conflictMode)) throw new AppError(400, '冲突处理方式不正确');

      const validGroups = groups(), ids = new Set();
      const rules = body.rules.map(r => {
        if (!r || !VALID_FIELDS.has(r.field) || typeof r.enabled !== 'boolean') {
          throw new AppError(400, '请选择匹配字段并检查规则格式');
        }
        const matchMode = r.matchMode === undefined ? 'any' : r.matchMode;
        if (!VALID_MATCH_MODES.has(matchMode)) throw new AppError(400, '匹配模式不正确');

        const rawKeywords = r.keywords === undefined ? [] : r.keywords;
        if (!Array.isArray(rawKeywords) || rawKeywords.length > 10) {
          throw new AppError(400, '请选择匹配字段，并填写1–10个关键词');
        }
        const keywords = [...new Set(rawKeywords.map(k => text(k, '关键词', 100)))];
        if (r.field !== 'attributes') {
          if (keywords.length < 1 || keywords.some(k => !k)) {
            throw new AppError(400, '请选择匹配字段，并填写1–10个关键词');
          }
          if (matchMode === 'regex') {
            for (const pattern of keywords) compileSafeRegex(pattern);
          }
        } else if (keywords.some(k => !k)) {
          throw new AppError(400, '关键词不能为空');
        }

        const rawExcludes = r.excludeKeywords === undefined ? [] : r.excludeKeywords;
        if (!Array.isArray(rawExcludes) || rawExcludes.length > 10) {
          throw new AppError(400, '排除词最多 10 个');
        }
        const excludeKeywords = [...new Set(rawExcludes.map(k => text(k, '排除词', 100)))];
        if (excludeKeywords.some(k => !k)) throw new AppError(400, '排除词不能为空');

        const conditions = normalizeConditions(r.conditions);
        if (r.field === 'attributes' && !hasActiveCondition(conditions)) {
          throw new AppError(400, '按属性匹配时请至少设置一个视频属性条件');
        }

        const groupId = requireId(r.groupId);
        if (!validGroups.has(groupId)) throw new AppError(400, '规则的目标分组不存在');
        const id = r.id ? requireId(r.id) : randomUUID();
        if (ids.has(id)) throw new AppError(400, '规则编号不能重复');
        ids.add(id);

        return {
          id,
          field: r.field,
          keywords,
          groupId,
          enabled: r.enabled,
          options: { matchMode, excludeKeywords, conditions }
        };
      });

      transaction(db, () => {
        db.exec('DELETE FROM classification_rules;DELETE FROM classification_previews');
        const insert = db.prepare('INSERT INTO classification_rules (id,position,field,keywords,groupId,enabled,options) VALUES(?,?,?,?,?,?,?)');
        rules.forEach((r, i) => insert.run(r.id, i, r.field, JSON.stringify(r.keywords), r.groupId, Number(r.enabled), JSON.stringify(r.options)));
        db.prepare('UPDATE classification_settings SET version=version+1,applyToNewUploads=?,conflictMode=? WHERE id=1')
          .run(Number(body.applyToNewUploads), conflictMode);
      });
      return this.get();
    },
    onUpload(id) {
      const row = db.prepare(`SELECT ${columns} FROM videos WHERE id=?`).get(id);
      if (row.groupId !== null) return null;
      try {
        const config = settings();
        if (!config.applyToNewUploads) return null;
        const rules = compile(config);
        const metaMap = loadMetaMap(rules, id);
        const found = matches(row, rules, config.conflictMode, metaMap), valid = groups();
        if (found.length > 1) return '文件已保存，分类规则命中多个分组，已保留在未分组。';
        if (found.length === 1 && valid.has(found[0])) db.prepare('UPDATE videos SET groupId=?,groupRevision=groupRevision+1 WHERE id=?').run(found[0], id);
        return null;
      } catch {
        return '自动分类未完成，文件已保存。请检查规则后重新预览分类。';
      }
    },
    preview(body = {}, now = Date.now()) {
      const scope = body.scope ?? 'ungrouped';
      if (!VALID_SCOPES.has(scope)) throw new AppError(400, '分类范围不正确');
      const config = settings(), rules = compile(config);
      if (!rules.length) throw new AppError(400, '请先保存至少一条启用的规则');
      const metaMap = loadMetaMap(rules);
      const targetGroups = groups(), token = randomUUID(), expiresAt = now + TTL;
      const result = { token, expiresAt, scope, scanned: 0, eligible: 0, changed: 0, unchanged: 0, conflicts: 0, unmatched: 0, excludedGrouped: 0, groups: [], samples: [], conflictSamples: [] }, counts = new Map();
      transaction(db, () => {
        db.exec('DELETE FROM classification_previews');
        db.prepare('INSERT INTO classification_previews VALUES(?,?,?)').run(token, expiresAt, signature(config));
        const insert = db.prepare('INSERT INTO classification_preview_items VALUES(?,?,?,?,?,?)');
        for (const row of db.prepare(`SELECT ${columns} FROM videos WHERE state='ready' ORDER BY createdAt,id`).iterate()) {
          result.scanned++;
          if (scope === 'ungrouped' && row.groupId !== null) { result.excludedGrouped++; continue; }
          result.eligible++;
          const found = matches(row, rules, config.conflictMode, metaMap);
          if (found.length > 1) {
            result.conflicts++;
            if (result.conflictSamples.length < 10) result.conflictSamples.push({ title: row.title, originalName: row.originalName, targets: found.map(id => targetGroups.get(id)) });
            continue;
          }
          if (!found.length) { result.unmatched++; continue; }
          const target = found[0];
          if (target === row.groupId) { result.unchanged++; continue; }
          result.changed++;
          counts.set(target, (counts.get(target) || 0) + 1);
          insert.run(token, row.id, row.groupId, target, fingerprint(row), row.groupRevision);
          if (result.samples.length < 50) result.samples.push({ title: row.title, originalName: row.originalName, from: targetGroups.get(row.groupId) || '未分组', to: targetGroups.get(target) });
        }
      });
      result.groups = [...counts].map(([id, count]) => ({ id, name: targetGroups.get(id), count }));
      return result;
    },
    apply(token, now = Date.now()) {
      requireId(token);
      const plan = db.prepare('SELECT * FROM classification_previews WHERE token=?').get(token);
      if (!plan) throw new AppError(409, '预览已失效，请重新预览（新预览会替换旧预览）');
      if (plan.expiresAt <= now) { db.prepare('DELETE FROM classification_previews WHERE token=?').run(token); throw new AppError(409, '预览已过期，请重新预览'); }
      if (plan.signature !== signature(settings())) throw new AppError(409, '规则已变化，请重新预览');
      return transaction(db, () => {
        const targets = groups();
        for (const row of db.prepare('SELECT p.*,v.* FROM classification_preview_items p LEFT JOIN videos v ON v.id=p.videoId WHERE p.token=?').iterate(token)) {
          if (!row.id || !targets.has(row.toGroup) || row.state !== 'ready' || fingerprint(row) !== row.snapshot) {
            throw new AppError(409, '视频资料或分组已变化，请重新预览；本次未移动任何视频');
          }
        }
        const count = db.prepare('SELECT COUNT(*) AS n FROM classification_preview_items WHERE token=?').get(token).n;
        const batchId = count ? randomUUID() : null;
        if (count) {
          db.exec('DELETE FROM classification_batches');
          db.prepare('INSERT INTO classification_batches(id,createdAt,count) VALUES(?,?,?)').run(batchId, now, count);
          const move = db.prepare('UPDATE videos SET groupId=?,groupRevision=groupRevision+1 WHERE id=?');
          const log = db.prepare('INSERT INTO classification_batch_items VALUES(?,?,?,?,?)');
          for (const row of db.prepare('SELECT * FROM classification_preview_items WHERE token=?').iterate(token)) {
            move.run(row.toGroup, row.videoId);
            log.run(batchId, row.videoId, row.fromGroup, row.toGroup, row.revision + 1);
          }
        }
        db.prepare('DELETE FROM classification_previews WHERE token=?').run(token);
        return { moved: count, batchId };
      });
    },
    undo(batchId) {
      requireId(batchId);
      const batch = lastBatch();
      if (!batch || batch.id !== batchId) throw new AppError(409, '只能撤销最近一次尚未撤销的分类');
      return transaction(db, () => {
        const validGroups = groups();
        let restored = 0, skipped = 0;
        const move = db.prepare('UPDATE videos SET groupId=?,groupRevision=groupRevision+1 WHERE id=?');
        for (const row of db.prepare('SELECT p.*,v.groupId,v.groupRevision,v.state FROM classification_batch_items p LEFT JOIN videos v ON v.id=p.videoId WHERE p.batchId=?').iterate(batchId)) {
          if (row.state !== 'ready' || row.groupId !== row.toGroup || row.groupRevision !== row.appliedRevision || (row.fromGroup !== null && !validGroups.has(row.fromGroup))) {
            skipped++;
            continue;
          }
          move.run(row.fromGroup, row.videoId);
          restored++;
        }
        db.prepare('UPDATE classification_batches SET undoneAt=? WHERE id=?').run(Date.now(), batchId);
        db.exec('DELETE FROM classification_previews');
        return { restored, skipped };
      });
    },
    getMetadataStatus,
    startMetadataScan,
    cancelMetadataScan,
    deleteMetadata,
    close
  };
}

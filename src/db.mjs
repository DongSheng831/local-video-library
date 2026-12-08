import { statSync } from 'node:fs';
import { AppError, requireId, text } from './errors.mjs';
import { hashFileSync } from './media.mjs';

/**
 * Executes `fn` inside a SQLite transaction, rolling back on error.
 */
export function transaction(db, fn) {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/**
 * Idempotently adds missing columns to a SQLite table using a single PRAGMA table_info read.
 */
export function ensureColumns(db, table, specs) {
  const existing = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name));
  for (const [name, definition] of specs) {
    if (!existing.has(name)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
    }
  }
}

/**
 * Validates and deduplicates an array of up to 50 tags.
 */
export function normalizeTags(tags = [], { caseInsensitive = true } = {}) {
  if (!Array.isArray(tags) || tags.length > 50) throw new AppError(400, '标签最多 50 个');
  const seen = new Set();
  const out = [];
  for (const raw of tags) {
    const clean = text(raw, '标签', 40);
    if (!clean) continue;
    const key = caseInsensitive ? clean.toLowerCase() : clean;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

/**
 * Merges incoming normalized tags into an existing tag list case-insensitively up to the 50-tag limit.
 */
export function mergeTags(currentTags, incomingTags) {
  const seen = new Set(currentTags.map(t => String(t).trim().toLowerCase()));
  const merged = [...currentTags];
  for (const tag of incomingTags) {
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(tag);
  }
  if (merged.length > 50) throw new AppError(400, '部分视频标签总数将超过 50 个上限');
  return merged;
}

/**
 * Returns a cached SHA-256 content hash when mtime matches, otherwise recomputes and persists it.
 */
export function resolveCachedHash(db, table, path, row) {
  let stat;
  try { stat = statSync(path); } catch { return null; }
  if (row.contentHash && row.hashMtime === stat.mtimeMs) return row.contentHash;
  const hash = hashFileSync(path);
  db.prepare(`UPDATE ${table} SET contentHash=?,hashMtime=? WHERE id=?`).run(hash, stat.mtimeMs, row.id);
  return hash;
}

/**
 * Appends standard video query filters (group, view, q, tag, orientation) to a WHERE clause and parameter list.
 */
export function appendVideoFilters(where, values, query, { prefix = '', tagsTable = 'videos', validateGroupId = false } = {}) {
  if (query.group === 'ungrouped') where += ` AND ${prefix}groupId IS NULL`;
  else if (query.group) {
    if (validateGroupId) requireId(query.group);
    where += ` AND ${prefix}groupId=?`;
    values.push(query.group);
  }
  if (query.view === 'favorites') where += ` AND ${prefix}favorite=1`;
  if (query.view === 'recent') where += ` AND ${prefix}lastViewedAt IS NOT NULL`;
  const q = text(query.q, '搜索文字', 200);
  if (q) {
    where += ` AND (instr(lower(${prefix}title),lower(?))>0 OR EXISTS(SELECT 1 FROM json_each(${tagsTable}.tags) WHERE instr(lower(value),lower(?))>0) OR instr(lower(${prefix}originalName),lower(?))>0)`;
    values.push(q, q, q);
  }
  const tag = text(query.tag, '标签', 40);
  if (tag) {
    where += ` AND EXISTS(SELECT 1 FROM json_each(${tagsTable}.tags) WHERE lower(trim(value))=lower(?))`;
    values.push(tag);
  }
  if (query.orientation === 'portrait') {
    where += ` AND ${prefix}width IS NOT NULL AND ${prefix}height IS NOT NULL AND ${prefix}width > 0 AND ${prefix}height > ${prefix}width`;
  } else if (query.orientation === 'landscape') {
    where += ` AND ${prefix}width IS NOT NULL AND ${prefix}height IS NOT NULL AND ${prefix}height > 0 AND ${prefix}width >= ${prefix}height`;
  }
  return where;
}

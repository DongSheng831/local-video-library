import { existsSync, lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROJECT_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

export function human(bytes, decimals = 2) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes, i = 0;
  while (value >= 1024 && i < units.length - 1) { value /= 1024; i++; }
  return `${i ? value.toFixed(decimals) : value} ${units[i]}`;
}

export function progressBar(ratio, width = 20) {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
  const filled = Math.round(clamped * width);
  return `[${'█'.repeat(filled)}${'░'.repeat(width - filled)}] ${(clamped * 100).toFixed(1)}%`;
}

export function pickBinary(name, explicit = '') {
  if (explicit) return explicit;
  const ext = process.platform === 'win32' ? '.exe' : '';
  const candidates = [
    ...(process.platform === 'win32' ? [join('E:\\YingkuTools', `${name}.exe`)] : []),
    join(PROJECT_ROOT, 'tools', 'ffmpeg', `${name}${ext}`),
    name
  ];
  return candidates.find(p => p === name || existsSync(p)) || name;
}

export function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function readJsonSafe(path, fallback = null) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(path, value) {
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(value, null, 2), { flag: 'wx', flush: true });
  renameSync(temp, path);
}

// 拒绝路径的任意祖先为符号链接/目录联接，避免写到解析边界之外。
export function noLinks(path) {
  let current = resolve(path);
  while (true) {
    let st;
    try { st = lstatSync(current); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (st?.isSymbolicLink()) throw new Error(`不支持链接路径：${current}`);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return resolve(path);
}

export function isPathInside(parent, child) {
  const rel = relative(resolve(parent), resolve(child));
  return !rel || (!rel.startsWith('..') && !isAbsolute(rel));
}

export function makeAbortError() {
  return Object.assign(new Error('用户主动安全停止'), { name: 'AbortError', code: 'ABORT_ERR' });
}

export function summarizeResults(results) {
  const counts = { replaced: 0, kept: 0, skipped: 0, failed: 0 };
  let saved = 0;
  for (const r of results) {
    counts[r.status] = (counts[r.status] || 0) + 1;
    if (r.status === 'replaced' && r.saved > 0) saved += r.saved;
  }
  return { counts, saved };
}

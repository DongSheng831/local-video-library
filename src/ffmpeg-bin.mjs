import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));

/**
 * Resolves a media binary path with E:\YingkuTools prioritized ahead of bundled tools/ffmpeg/.
 */
export function pickMediaBinary(name) {
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  const winTool = process.platform === 'win32' ? join('E:\\YingkuTools', exe) : null;
  if (winTool && existsSync(winTool)) return winTool;
  const bundled = join(REPO_ROOT, 'tools', 'ffmpeg', exe);
  return existsSync(bundled) ? bundled : name;
}

/**
 * Resolves and verifies availability of an ffmpeg/ffprobe binary by running `-version`.
 */
export async function probeMediaBinary(name, explicit) {
  if (explicit === null || explicit === false) return { available: false, bin: null };
  const candidate = typeof explicit === 'string' && explicit.trim()
    ? explicit.trim()
    : pickMediaBinary(name);
  try {
    await execFileAsync(candidate, ['-version'], { timeout: 5000, windowsHide: true });
    return { available: true, bin: candidate };
  } catch {
    return { available: false, bin: null };
  }
}

/**
 * Returns a plain snapshot of a background scan job's progress and state.
 */
export function snapshotScanJob(job) {
  if (!job) return null;
  return {
    running: job.running,
    cancelled: job.cancelled,
    scope: job.scope,
    total: job.total,
    done: job.done,
    succeeded: job.succeeded,
    failed: job.failed,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt
  };
}

/**
 * Marks an active scan job as cancelled and returns the updated snapshot response.
 */
export function cancelScanJob(job) {
  if (job?.running) {
    job.cancelled = true;
    job.running = false;
    job.finishedAt = Date.now();
  }
  return { ok: true, job: snapshotScanJob(job) };
}

/**
 * Starts a bounded 2-worker background scan job over `items` and tracks progress until completion or cancellation.
 */
export function createScanJob(scope, items, worker, isClosed) {
  const job = {
    running: items.length > 0,
    cancelled: false,
    scope,
    total: items.length,
    done: 0,
    succeeded: 0,
    failed: 0,
    startedAt: Date.now(),
    finishedAt: items.length === 0 ? Date.now() : null
  };
  if (items.length > 0) {
    let cursor = 0;
    const workerCount = Math.min(2, items.length);
    const runWorker = async () => {
      while (!isClosed() && !job.cancelled) {
        const idx = cursor++;
        if (idx >= items.length) break;
        const ok = await worker(items[idx]);
        if (isClosed()) break;
        job.done++;
        if (ok) job.succeeded++;
        else job.failed++;
      }
    };
    Promise.all(Array.from({ length: workerCount }, runWorker)).finally(() => {
      job.running = false;
      job.finishedAt = Date.now();
    });
  }
  return job;
}

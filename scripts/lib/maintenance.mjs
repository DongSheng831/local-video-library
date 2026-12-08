import { existsSync, mkdirSync, readdirSync, statSync, copyFileSync, renameSync, rmSync, writeFileSync, constants, openSync, readSync, writeSync, fsyncSync, closeSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { acquireLock } from '../../src/instance.mjs';
import { requireId } from '../../src/errors.mjs';
import { hashFileSync } from '../../src/media.mjs';
import { isPathInside, makeAbortError, noLinks, readJson, writeJsonAtomic } from './common.mjs';
import { transcodeOne, VALID_ENCODERS, VALID_PRESETS, VALID_VERIFY_MODES } from './transcode.mjs';

export { noLinks };

const MARKER = '.video-maintenance.json';
function flushFile(path) { const fd=openSync(path,'r+'); try{fsyncSync(fd);}finally{closeSync(fd);} }
function checkBackup(root, backup, fresh) {
  if (!backup) throw new Error('真实执行必须提供 --backup 库外备份目录');
  backup = noLinks(backup);
  if (isPathInside(root, backup) || isPathInside(backup, root)) throw new Error('备份目录必须位于库外，且不能是库的祖先目录');
  if (fresh && existsSync(backup)) throw new Error('备份目录已存在，请指定一个新目录');
  return backup;
}
const DB_FILES = ['library.sqlite', 'library.sqlite-wal', 'library.sqlite-shm', 'library.sqlite-journal'];
function collectAll(root, dir = root) {
  const files = [];
  for (const item of readdirSync(dir,{withFileTypes:true})) {
    if (dir === root && ['service.lock','service.lock.claim','runtime.json',MARKER].includes(item.name)) continue;
    const path = join(dir,item.name); noLinks(path);
    if (item.isDirectory()) files.push(...collectAll(root,path));
    else if (item.isFile()) files.push({path:relative(root,path),size:statSync(path).size});
    else throw new Error(`不支持的文件类型：${path}`);
  }
  return files;
}
function collectFiles(root, scope = 'full', plan = []) {
  if (scope === 'full') return collectAll(root);
  const files = [];
  for (const name of DB_FILES) {
    const path = join(root, name); noLinks(path);
    if (existsSync(path)) files.push({ path: name, size: statSync(path).size });
  }
  for (const id of plan) {
    const rel = join('videos', id), path = join(root, rel); noLinks(path);
    if (existsSync(path)) files.push({ path: rel, size: statSync(path).size });
  }
  return files;
}
async function hashFileAbortable(filePath, signal, onBytes = null) {
  if (signal?.aborted) throw makeAbortError();
  const hash = createHash('sha256');
  const fd = openSync(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let readBytes = 0, totalRead = 0;
    while ((readBytes = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      if (signal?.aborted) throw makeAbortError();
      hash.update(buffer.subarray(0, readBytes));
      totalRead += readBytes;
      onBytes?.(readBytes);
      if (totalRead % (16 * 1024 * 1024) === 0) await new Promise(r => setImmediate(r));
    }
    if (signal?.aborted) throw makeAbortError();
    return hash.digest('hex');
  } finally { closeSync(fd); }
}
async function copyAndHashAbortable(source, target, signal, onBytes = null) {
  if (signal?.aborted) throw makeAbortError();
  const inFd = openSync(source, 'r');
  let outFd = null;
  let completed = false;
  const hash = createHash('sha256');
  try {
    outFd = openSync(target, 'wx');
    const buffer = Buffer.allocUnsafe(4 * 1024 * 1024);
    let readBytes = 0, totalCopied = 0;
    while ((readBytes = readSync(inFd, buffer, 0, buffer.length, null)) > 0) {
      if (signal?.aborted) throw makeAbortError();
      hash.update(buffer.subarray(0, readBytes));
      let written = 0;
      while (written < readBytes) {
        written += writeSync(outFd, buffer, written, readBytes - written);
      }
      totalCopied += readBytes;
      onBytes?.(readBytes);
      if (totalCopied % (32 * 1024 * 1024) === 0) await new Promise(r => setImmediate(r));
    }
    if (signal?.aborted) throw makeAbortError();
    fsyncSync(outFd);
    completed = true;
    return hash.digest('hex');
  } finally {
    try { closeSync(inFd); } catch {}
    if (outFd !== null) { try { closeSync(outFd); } catch {} }
    if (!completed) { try { rmSync(target, { force: true }); } catch {} }
  }
}
function loadCachedVideoHashes(root) {
  const map = new Map();
  try {
    const db = new DatabaseSync(join(root, 'library.sqlite'), { readOnly: true });
    try {
      const cols = db.prepare('PRAGMA table_info(videos)').all().map(c => c.name);
      if (cols.includes('contentHash') && cols.includes('hashMtime')) {
        for (const r of db.prepare("SELECT id, contentHash, hashMtime FROM videos WHERE state='ready' AND contentHash IS NOT NULL AND hashMtime IS NOT NULL").all()) {
          map.set(r.id, { contentHash: r.contentHash, hashMtime: r.hashMtime });
        }
      }
    } finally { db.close(); }
  } catch {}
  return map;
}
function fastSourceHash(source, snapshot) {
  const st = statSync(source);
  if (snapshot && snapshot.mtimeMs !== undefined && st.size === snapshot.size && st.mtimeMs === snapshot.mtimeMs) {
    return snapshot.hash;
  }
  return hashFileSync(source);
}
async function inventory(root, { scope = 'full', plan = [], onProgress = null, signal = null } = {}) {
  const candidates = collectFiles(root, scope, plan);
  const bytesTotal = candidates.reduce((s, f) => s + f.size, 0);
  const cachedHashes = loadCachedVideoHashes(root);
  const files = [];
  let bytesDone = 0;
  for (let i = 0; i < candidates.length; i++) {
    if (signal?.aborted) throw makeAbortError();
    const entry = candidates[i];
    const fullPath = join(root, entry.path);
    const st = statSync(fullPath);
    const vidMatch = /^videos[\\/]([^\\/]+)$/.exec(entry.path);
    const cached = vidMatch ? cachedHashes.get(vidMatch[1]) : null;
    const hash = (cached && cached.contentHash && cached.hashMtime === st.mtimeMs)
      ? cached.contentHash
      : await hashFileAbortable(fullPath, signal);
    bytesDone += entry.size;
    files.push({ path: entry.path, size: entry.size, mtimeMs: st.mtimeMs, hash });
    onProgress?.({ stage: 'backup-scan', index: i + 1, total: candidates.length, bytesDone, bytesTotal });
  }
  return { files, bytesTotal };
}
async function lockRoot(root, fn) {
  noLinks(root);
  for(const path of ['library.sqlite','library.sqlite-wal','library.sqlite-shm','library.sqlite-journal','service.lock','service.lock.claim',MARKER,'temp'])noLinks(join(root,path));
  if (!existsSync(join(root,'library.sqlite'))) throw new Error('找不到 library.sqlite');
  const lock = join(root,'service.lock'), instance = randomUUID();
  const acquired = await acquireLock(lock,{pid:process.pid,instance,startedAt:Date.now()-process.uptime()*1000});
  if (!acquired.acquired) throw new Error('映库正在运行，请先停止');
  try { return await fn(); }
  finally { if (existsSync(lock) && readJson(lock).instance === instance) rmSync(lock); }
}
function openMaintenanceDb(root) {
  // 不调用 openStore/recover，不清理上传或迁移应用数据。
  const db = new DatabaseSync(join(root,'library.sqlite'),{timeout:5000});
  try {
    const columns = db.prepare('PRAGMA table_info(videos)').all().map(c=>c.name);
    for (const column of ['size','contentHash','hashMtime','width','height']) if (!columns.includes(column)) throw new Error(`数据库缺少 ${column}，请先正常升级映库`);
    db.exec(`CREATE TABLE IF NOT EXISTS video_compressions (id TEXT PRIMARY KEY, outputHash TEXT NOT NULL, runId TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS video_maintenance_identity (identity TEXT PRIMARY KEY);`);
    if (!db.prepare('SELECT identity FROM video_maintenance_identity').get()) db.prepare('INSERT INTO video_maintenance_identity VALUES (?)').run(randomUUID());
    return db;
  } catch (error) { db.close(); throw error; }
}
function inspectRecoveryIdentity(root, identity) {
  const db=new DatabaseSync(join(root,'library.sqlite'),{readOnly:true});
  try {
    const tables=db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row=>row.name);
    if(!tables.includes('video_maintenance_identity')||!tables.includes('video_compressions')||db.prepare('SELECT identity FROM video_maintenance_identity').get()?.identity!==identity)throw new Error('不是原视频库，拒绝恢复');
  }finally{db.close();}
}
function updateMedia(db,id,path,hash,width,height) {
  const st = statSync(path);
  const result = db.prepare("UPDATE videos SET size=?,contentHash=?,hashMtime=?,width=?,height=? WHERE id=? AND state='ready'")
    .run(st.size,hash,st.mtimeMs,width,height,id);
  if (result.changes !== 1) throw new Error('视频记录已变化，停止维护');
}
export function validateBatchOptions(options) {
  if (!Number.isSafeInteger(options.top) || options.top < 1) throw new Error('top 必须是正整数');
  if (!Number.isFinite(options.crf) || options.crf < 0 || options.crf > 51) throw new Error('crf 无效');
  if (!Number.isFinite(options.minSaving) || options.minSaving < 0 || options.minSaving >= 1) throw new Error('min-saving 无效');
  if (options.concurrency !== undefined && options.concurrency !== 1) throw new Error('安全维护仅支持 concurrency=1');
  if (!VALID_ENCODERS.includes(options.encoder)) throw new Error('encoder 无效');
  if (!VALID_PRESETS.includes(options.preset)) throw new Error('preset 无效');
  if (!['full', 'candidates'].includes(options.backupScope)) throw new Error('backup-scope 无效，仅支持 full 或 candidates');
  if (options.verifyMode !== undefined && !VALID_VERIFY_MODES.includes(options.verifyMode)) throw new Error('verify-mode 无效，仅支持 full 或 fast');
}
function planOf(report, options) {
  const top = options.top ?? 25;
  validateBatchOptions({
    top,
    crf: options.crf ?? 28,
    minSaving: options.minSaving ?? 0.15,
    concurrency: options.concurrency,
    encoder: options.encoder ?? 'libx265',
    preset: options.preset ?? 'veryfast',
    backupScope: options.backupScope ?? 'full'
  });
  const source = report.candidates ?? [];
  if (!Array.isArray(source)) throw new Error('报告 candidates 必须是数组');
  const ids = new Set();
  for (const row of source) { requireId(row.id); ids.add(row.id); }
  return [...ids].slice(0,top);
}

export async function runBatch(report, options = {}, hooks = {}) {
  const plan = planOf(report,options), results = [];
  if (!options.apply || !plan.length) return {plan,results,dryRun:!options.apply};
  const backupScope = options.backupScope ?? 'full';
  const signal = options.signal || null;
  const root = noLinks(options.data || 'data'), backup = checkBackup(root,options.backup,true);
  return lockRoot(root,async()=>{
    if (existsSync(join(root,MARKER))) throw new Error('发现未完成维护，请先用 --recover 和原备份目录恢复');
    // 取得共享锁后再次检查，覆盖停服前检查与停止之间的新上传窗口。
    const uploadCheck=new DatabaseSync(join(root,'library.sqlite'),{readOnly:true});
    try{if(uploadCheck.prepare("SELECT count(*) AS count FROM videos WHERE state='uploading'").get().count)throw new Error('存在未完成上传，未备份或替换视频，请先恢复正常服务处理上传');}
    finally{uploadCheck.close();}
    // 先完整备份并逐文件验证，再打开可写数据库；备份阶段支持随时安全中止并清理未完成备份。
    let files;
    try {
      const inv = await inventory(root, { scope: backupScope, plan, onProgress: options.onProgress, signal });
      files = inv.files;
      mkdirSync(backup,{recursive:true});
      let copiedBytes = 0;
      options.onProgress?.({ stage: 'backup-copy-start', index: 0, total: files.length, bytesDone: 0, bytesTotal: inv.bytesTotal });
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        const source = join(root,file.path), target = join(backup,'data',file.path);
        mkdirSync(dirname(target),{recursive:true});
        let fileProg = 0, lastEmit = 0;
        const bump = weight => n => {
          fileProg += n * weight;
          const t = Date.now();
          if (t - lastEmit < 250) return;
          lastEmit = t;
          options.onProgress?.({ stage: 'backup-copy', index: i + 1, total: files.length, bytesDone: Math.min(inv.bytesTotal, Math.round(copiedBytes + Math.min(fileProg, file.size))), bytesTotal: inv.bytesTotal });
        };
        const sourceHash = await copyAndHashAbortable(source, target, signal, bump(0.7));
        const targetHash = await hashFileAbortable(target, signal, bump(0.3));
        if (targetHash !== file.hash || sourceHash !== file.hash) throw new Error('备份校验失败，未替换任何视频');
        file.mtimeMs = statSync(source).mtimeMs;
        copiedBytes += file.size;
        options.onProgress?.({ stage: 'backup-copy', index: i + 1, total: files.length, bytesDone: copiedBytes, bytesTotal: inv.bytesTotal });
      }
    } catch (error) {
      if (error?.code === 'ABORT_ERR' || signal?.aborted) {
        if (existsSync(backup)) rmSync(backup, { recursive: true, force: true });
        return { plan, results: [], backup: null, saved: 0, stoppedEarly: true };
      }
      throw error;
    }
    const runId = randomUUID(), manifest = {version:1,root,runId,scope:backupScope,files,verified:true};
    writeJsonAtomic(join(backup,'manifest.json'),manifest);
    const journalPath = join(backup,'journal.json'), journal = {version:1,root,runId,complete:false,
      parameters:{encoder:options.encoder||'libx265',crf:options.crf??28,preset:options.preset||'veryfast',minSaving:options.minSaving??0.15,verifyMode:options.verifyMode??'full',audio:'copy',resize:false},entries:[],results};
    const workDir = join(root,'temp',`compression-${runId}`);
    const db = openMaintenanceDb(root);
    try {
      manifest.identity = db.prepare('SELECT identity FROM video_maintenance_identity').get().identity; writeJsonAtomic(join(backup,'manifest.json'),manifest);
      writeJsonAtomic(journalPath,journal);
      writeFileSync(join(root,MARKER),JSON.stringify({backup,runId}),{flag:'wx',flush:true});
      mkdirSync(workDir,{recursive:true});
      let savedTotal = 0;
      let stoppedEarly = false;
      for (const id of plan) {
        if (signal?.aborted) { stoppedEarly = true; break; }
        await hooks.beforeItem?.({id,index:results.length+1,total:plan.length});
        if (signal?.aborted) { stoppedEarly = true; break; }
        const row = db.prepare('SELECT * FROM videos WHERE id=?').get(id), source = join(root,'videos',id);
        if (!row || row.state !== 'ready' || !existsSync(source)) { results.push({id,status:'skipped',reason:'文件缺失或未完成入库'}); writeJsonAtomic(journalPath,journal); continue; }
        const snapshot = files.find(f=>f.path === relative(root,source));
        noLinks(source); const itemStart = Date.now(); const beforeHash = fastSourceHash(source, snapshot), prior = db.prepare('SELECT * FROM video_compressions WHERE id=?').get(id);
        if (prior?.outputHash === beforeHash) { results.push({id,status:'skipped',reason:'此文件已压缩过'}); writeJsonAtomic(journalPath,journal); continue; }
        if (!snapshot || snapshot.hash !== beforeHash) throw new Error('原件与备份不一致，停止维护');
        const result = await transcodeOne({id,videosDir:join(root,'videos'),originalName:row.originalName,
          outputPath:join(workDir,`${id}.mp4`),ffmpeg:options.ffmpeg,ffprobe:options.ffprobe,
          encoder:options.encoder,crf:options.crf,preset:options.preset,minSavingRatio:options.minSaving ?? 0.15,verifyMode:options.verifyMode ?? 'full',signal,
          onProgress: options.onProgress ? p => options.onProgress({ ...p, index: results.length + 1, total: plan.length, beforeSize: snapshot.size, savedTotal }) : null});
        if (result.status === 'aborted') { stoppedEarly = true; break; }
        if (result.status === 'produced') {
          const entry = {id,state:'prepared',beforeHash,afterHash:hashFileSync(result.outputPath),
            before:{width:row.width,height:row.height},prior:prior || null};
          journal.entries.push(entry); writeJsonAtomic(journalPath,journal); await hooks.phase?.('prepared',entry);
          if (fastSourceHash(source, snapshot) !== beforeHash) throw new Error('替换前原件发生变化');
          flushFile(result.outputPath);
          (hooks.rename || renameSync)(result.outputPath,source); // 失败即停止，绝不直接复制覆盖。
          entry.state = 'file-replaced'; writeJsonAtomic(journalPath,journal); await hooks.phase?.('file-replaced',entry);
          db.exec('BEGIN IMMEDIATE');
          try {
            updateMedia(db,id,source,entry.afterHash,result.afterInfo.width,result.afterInfo.height);
            db.prepare('INSERT OR REPLACE INTO video_compressions VALUES (?,?,?)').run(id,entry.afterHash,runId);
            await hooks.phase?.('before-db-commit',entry); db.exec('COMMIT');
          } catch (error) { db.exec('ROLLBACK'); throw error; }
          entry.state = 'metadata-committed'; writeJsonAtomic(journalPath,journal); await hooks.phase?.('metadata-committed',entry);
          entry.state = 'complete'; result.status = 'replaced'; result.outputPath = source;
          savedTotal += result.saved || 0;
        }
        result.totalMs = Date.now() - itemStart;
        results.push(result); writeJsonAtomic(journalPath,journal); options.onResult?.(result);
        if (signal?.aborted) { stoppedEarly = true; break; }
      }
      journal.complete = true;
      if (stoppedEarly) journal.stoppedEarly = true;
      writeJsonAtomic(journalPath,journal); rmSync(join(root,MARKER), { force: true });
      rmSync(workDir,{recursive:true,force:true});
      return {plan,results,backup,saved:results.filter(r=>r.status==='replaced').reduce((s,r)=>s+r.saved,0),stoppedEarly};
    } finally { db.close(); }
  });
}

export async function recoverBatch(options = {}, hooks = {}) {
  const root = noLinks(options.data || 'data'), backup = checkBackup(root,options.backup,false);
  return lockRoot(root,async()=>{
    noLinks(join(backup,'manifest.json')); noLinks(join(backup,'journal.json'));
    const manifest = readJson(join(backup,'manifest.json')), journal = readJson(join(backup,'journal.json'));
    requireId(manifest.runId);requireId(journal.runId);
    if (!manifest.verified || manifest.root !== root || journal.root !== root || manifest.runId !== journal.runId) throw new Error('备份身份不匹配');
    const marker = join(root,MARKER);
    if (existsSync(marker) && readJson(marker).runId !== journal.runId) throw new Error('另一个批次需要恢复');
    const workDir = noLinks(join(root,'temp',`compression-${journal.runId}`));
    inspectRecoveryIdentity(root,manifest.identity);
    const db = new DatabaseSync(join(root,'library.sqlite'),{timeout:5000});
    try {
      if (db.prepare('SELECT identity FROM video_maintenance_identity').get().identity !== manifest.identity) throw new Error('不是原视频库，拒绝恢复');
      // 所有项先做预检，不能恢复半批后才发现后续有冲突。
      for (const entry of journal.entries) {
        requireId(entry.id); const source = join(root,'videos',entry.id), original = join(backup,'data','videos',entry.id);
        noLinks(source); noLinks(original);
        const snapshot = manifest.files.find(f=>f.path === relative(root,source));
        if (!snapshot || snapshot.hash !== entry.beforeHash || hashFileSync(original) !== entry.beforeHash) throw new Error('备份摘要不匹配');
        const current = hashFileSync(source);
        if (![entry.beforeHash,entry.afterHash].includes(current)) throw new Error('视频后来已变化，拒绝覆盖');
        const compression=db.prepare('SELECT * FROM video_compressions WHERE id=?').get(entry.id);
        if(compression&&compression.runId!==journal.runId&&compression.runId!==entry.prior?.runId)throw new Error('视频后来属于其他压缩批次，拒绝覆盖');
        if (!db.prepare("SELECT id FROM videos WHERE id=? AND state='ready'").get(entry.id)) throw new Error('原视频记录不存在，拒绝恢复');
      }
      if (!existsSync(marker)) writeFileSync(marker,JSON.stringify({backup,runId:journal.runId}),{flag:'wx',flush:true});
      mkdirSync(workDir,{recursive:true});
      for (const entry of journal.entries) {
        const source = join(root,'videos',entry.id), original = join(backup,'data','videos',entry.id);
        if (hashFileSync(source) !== entry.beforeHash) {
          const staged = join(workDir,`${entry.id}.${randomUUID()}.restore`); copyFileSync(original,staged,constants.COPYFILE_EXCL);
          if (hashFileSync(staged) !== entry.beforeHash) throw new Error('恢复暂存校验失败');
          flushFile(staged);
          renameSync(staged,source);
        }
        await hooks.phase?.('restore-file',entry);
        db.exec('BEGIN IMMEDIATE');
        try {
          updateMedia(db,entry.id,source,entry.beforeHash,entry.before.width,entry.before.height);
          db.prepare('DELETE FROM video_compressions WHERE id=?').run(entry.id);
          if (entry.prior) db.prepare('INSERT INTO video_compressions VALUES (?,?,?)').run(entry.id,entry.prior.outputHash,entry.prior.runId);
          db.exec('COMMIT');
        } catch (error) { db.exec('ROLLBACK'); throw error; }
        await hooks.phase?.('restore-metadata',entry);
        entry.state = 'restored'; writeJsonAtomic(join(backup,'journal.json'),journal);
      }
      journal.restored = true; writeJsonAtomic(join(backup,'journal.json'),journal); rmSync(marker);
      rmSync(workDir,{recursive:true,force:true}); return {restored:journal.entries.length};
    } finally { db.close(); }
  });
}

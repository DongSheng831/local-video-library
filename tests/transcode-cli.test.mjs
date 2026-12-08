import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, existsSync, rmSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { transcodeOne } from '../scripts/lib/transcode.mjs';
import { runBatch } from '../scripts/lib/maintenance.mjs';
import { parseArgs as parseAutoArgs, selectBatchByBudget } from '../scripts/auto-compress.mjs';
import { openStore } from '../src/store.mjs';
import { hashFileSync } from '../src/media.mjs';
const cli=fileURLToPath(new URL('../scripts/transcode-batch.mjs',import.meta.url));
test('CLI 未知参数和NaN不能被静默忽略',()=>{
  for(const args of [['--typo'],['--top','NaN'],['--concurrency','2'],['--max-width','1280']]) {
    assert.throws(()=>execFileSync(process.execPath,[cli,...args],{stdio:'pipe',windowsHide:true}),error=>{
      assert.match(error.stderr.toString(),/未知参数|无效|整数|concurrency|缩放/); return error.status===1;
    });
  }
});
test('CLI 默认预演，空候选不读取data且不产生目录',t=>{
  const dir=mkdtempSync(join(tmpdir(),'transcode-cli-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const report=join(dir,'report.json'),data=join(dir,'absent');writeFileSync(report,JSON.stringify({candidates:[]}));
  const output=execFileSync(process.execPath,[cli,'--report',report,'--data',data],{encoding:'utf8',windowsHide:true});
  assert.match(output,/预演/);assert.equal(existsSync(data),false);
});
test('CLI 支持 --backup-scope candidates 预演并拒绝无效 --backup-scope',()=>{
  const dir=mkdtempSync(join(tmpdir(),'transcode-cli-scope-'));
  try{
    const report=join(dir,'report.json'),data=join(dir,'absent');
    writeFileSync(report,JSON.stringify({candidates:[{id:'11111111-1111-4111-8111-111111111111'}]}));
    const output=execFileSync(process.execPath,[cli,'--report',report,'--data',data,'--backup-scope','candidates'],{encoding:'utf8',windowsHide:true});
    assert.match(output,/候选 1 个/);
    assert.throws(()=>execFileSync(process.execPath,[cli,'--report',report,'--backup-scope','foo'],{stdio:'pipe',windowsHide:true}),error=>{
      assert.match(error.stderr.toString(),/backup-scope/);return error.status===1;
    });
  }finally{rmSync(dir,{recursive:true,force:true});}
});

function createMinimalLibrary(dataDir) {
  const store = openStore(dataDir);
  try {
    const payload = Buffer.from('dummy-video-bytes-for-abort-test');
    const row = store.beginVideo({ originalName: 'clip.mp4', title: '测试视频', expectedSize: payload.length });
    writeFileSync(store.videoPath(row.id), payload);
    store.completeUpload(row.id, hashFileSync(store.videoPath(row.id)), true);
    return row.id;
  } finally {
    store.close();
  }
}

test('transcodeOne 收到中止信号时安全返回 aborted 并清理临时目录', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'transcode-abort-one-'));
  try {
    const videosDir = join(dir, 'videos');
    mkdirSync(videosDir, { recursive: true });
    const id = '11111111-1111-4111-8111-111111111111';
    writeFileSync(join(videosDir, id), Buffer.from('test-data'));
    const controller = new AbortController();
    controller.abort();
    const res = await transcodeOne({
      id,
      videosDir,
      originalName: 'clip.mp4',
      outputPath: join(dir, 'out', `${id}.mp4`),
      signal: controller.signal
    });
    assert.equal(res.status, 'aborted');
    assert.equal(existsSync(join(dir, 'out')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runBatch 在备份阶段收到中止信号时自动清理不完整备份且不留维护标记', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'transcode-abort-backup-'));
  try {
    const dataDir = join(dir, 'data');
    const backupDir = join(dir, 'backup');
    const id = createMinimalLibrary(dataDir);
    const controller = new AbortController();
    const result = await runBatch(
      { candidates: [{ id }] },
      {
        data: dataDir,
        backup: backupDir,
        backupScope: 'candidates',
        apply: true,
        signal: controller.signal,
        onProgress: ev => { if (ev.stage === 'backup-scan') controller.abort(); }
      }
    );
    assert.equal(result.stoppedEarly, true);
    assert.equal(result.backup, null);
    assert.equal(existsSync(backupDir), false);
    assert.equal(existsSync(join(dataDir, '.video-maintenance.json')), false);
    assert.equal(existsSync(join(dataDir, 'service.lock')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runBatch 在转码循环收到中止信号时清除维护标记与锁并保留完整状态', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'transcode-abort-loop-'));
  try {
    const dataDir = join(dir, 'data');
    const backupDir = join(dir, 'backup');
    const id = createMinimalLibrary(dataDir);
    const controller = new AbortController();
    const result = await runBatch(
      { candidates: [{ id }] },
      {
        data: dataDir,
        backup: backupDir,
        backupScope: 'candidates',
        apply: true,
        signal: controller.signal
      },
      {
        beforeItem: () => controller.abort()
      }
    );
    assert.equal(result.stoppedEarly, true);
    assert.equal(result.results.length, 0);
    assert.equal(existsSync(join(dataDir, '.video-maintenance.json')), false);
    assert.equal(existsSync(join(dataDir, 'service.lock')), false);
    const journal = JSON.parse(readFileSync(join(backupDir, 'journal.json'), 'utf8'));
    assert.equal(journal.complete, true);
    assert.equal(journal.stoppedEarly, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('auto-compress 默认启用连续跑完模式，并按备份盘与数据盘剩余空间安全分批', () => {
  const def = parseAutoArgs([]);
  assert.equal(def.singleBatch, false);
  assert.equal(def.noKeepAwake, false);

  const custom = parseAutoArgs(['--single-batch', '--no-keep-awake']);
  assert.equal(custom.singleBatch, true);
  assert.equal(custom.noKeepAwake, true);

  const giB = 1024 ** 3;
  const items = [
    { id: 'huge', size: 5 * giB },
    { id: 'mid', size: 1.5 * giB },
    { id: 'small', size: 0.5 * giB }
  ];
  const picked = selectBatchByBudget(items, 15 * giB, 3 * giB);
  assert.deepEqual(picked.map(x => x.id), ['mid', 'small']);

  // 当只有超大片但预算严格受限于数据盘时，允许尝试唯一能安全落盘的较小视频
  const fallback = selectBatchByBudget([{ id: 'only-big', size: 2.5 * giB }], 15 * giB, 3 * giB);
  assert.deepEqual(fallback.map(x => x.id), ['only-big']);
});

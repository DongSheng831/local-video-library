import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, statSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { openStore } from '../src/store.mjs';
import * as maintenance from '../scripts/lib/maintenance.mjs';
import { ffprobeJson, transcodeOne } from '../scripts/lib/transcode.mjs';

const digest = path => createHash('sha256').update(readFileSync(path)).digest('hex');
function fixture(t, { audio = 2, width = 128, height = 192 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'transcode-synthetic-')), data = join(dir, 'data');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const media = join(dir, 'synthetic.mp4');
  const args = ['-v','error','-f','lavfi','-i',`testsrc2=size=${width}x${height}:rate=12:duration=2`];
  if (audio) args.push('-f','lavfi','-i','sine=frequency=440:duration=2');
  args.push('-map','0:v'); for (let i = 0; i < audio; i++) args.push('-map','1:a');
  args.push('-c:v','libx264','-crf','0','-preset','ultrafast','-pix_fmt','yuv420p','-c:a','aac','-f','mp4',media);
  execFileSync('ffmpeg', args, { windowsHide: true, stdio: 'pipe' });
  const store = openStore(data), v = store.beginVideo({ originalName: '合成.mp4', expectedSize: statSync(media).size });
  writeFileSync(store.videoPath(v.id), readFileSync(media)); store.completeUpload(v.id);
  store.updateVideo(v.id, { duration: 2, progress: 1, title: '保留标题', favorite: true }); store.close();
  return { dir, data, id: v.id, path: join(data, 'videos', v.id), backup: join(dir, 'backup'),
    options: { data, backup: join(dir, 'backup'), apply: true, crf: 32, preset: 'ultrafast', minSaving: 0, encoder: 'libx265' } };
}
function row(data, id) {
  const db = new DatabaseSync(join(data, 'library.sqlite')); try { return db.prepare('SELECT * FROM videos WHERE id=?').get(id); } finally { db.close(); }
}
test('预演仅校验报告且不创建目录，空候选不退回全库', async t => {
  const dir = mkdtempSync(join(tmpdir(),'transcode-dry-')); t.after(() => rmSync(dir,{recursive:true,force:true}));
  const data = join(dir,'nonexistent');
  const result = await maintenance.runBatch({ candidates: [], all: [{id:randomUUID()}] }, {data, apply:false});
  assert.equal(result.results.length,0); assert.equal(existsSync(data),false);
  await assert.rejects(() => maintenance.runBatch({candidates:[{id:'../escape'}]}, {data,apply:false}), /编号/);
});
test('真实转码备份、全部音轨、尺寸、元数据、Range与可重复恢复', async t => {
  const f = fixture(t), original = digest(f.path), initial = row(f.data,f.id);
  const result = await maintenance.runBatch({candidates:[{id:f.id},{id:f.id}]}, f.options);
  assert.equal(result.results.length,1); assert.equal(result.results[0].status,'replaced');
  assert.notEqual(digest(f.path),original); assert.equal(digest(join(f.backup,'data','videos',f.id)),original);
  const updated = row(f.data,f.id); assert.equal(updated.size,statSync(f.path).size); assert.equal(updated.contentHash,digest(f.path));
  assert.equal(updated.hashMtime,statSync(f.path).mtimeMs);
  for (const key of ['id','title','progress','duration','favorite','originalName','coverVersion']) assert.equal(updated[key],initial[key]);
  const info = await ffprobeJson('ffprobe',f.path); assert.equal(info.streams.filter(s=>s.codec_type==='audio').length,2);
  assert.equal(info.streams[0].width,128); assert.equal(info.streams[0].height,192);
  const { createApp } = await import('../src/server.mjs');
  const app = createApp({dataDir:f.data,port:0}); await app.start();
  try { const home=await fetch(app.origin), cookie=home.headers.get('set-cookie').split(';')[0];
    const response = await fetch(`${app.origin}/media/${f.id}`,{headers:{cookie,Range:'bytes=0-31'}});
    assert.equal(response.status,206); assert.equal(response.headers.get('content-type'),'video/mp4'); assert.equal((await response.arrayBuffer()).byteLength,32);
  } finally { await app.close(); }
  await maintenance.recoverBatch({data:f.data,backup:f.backup}); assert.equal(digest(f.path),original);
  assert.equal(row(f.data,f.id).size,statSync(f.path).size); assert.equal(row(f.data,f.id).progress,1);
  await maintenance.recoverBatch({data:f.data,backup:f.backup}); assert.equal(digest(f.path),original);
});
test('未完成维护标记阻止服务直接启动', async t => {
  const f=fixture(t,{audio:0}); writeFileSync(join(f.data,'.video-maintenance.json'),'{}');
  const {createApp}=await import('../src/server.mjs');
  assert.throws(()=>createApp({dataDir:f.data,port:0}),/维护|恢复/);
});
test('没有备份或服务持锁时拒绝执行，原件不变', async t => {
  const f=fixture(t,{audio:0}), hash=digest(f.path);
  await assert.rejects(()=>maintenance.runBatch({candidates:[{id:f.id}]},{...f.options,backup:null}),/backup|备份/);
  writeFileSync(join(f.data,'service.lock'),JSON.stringify({pid:process.pid,startedAt:Date.now()-process.uptime()*1000,instance:randomUUID()}));
  await assert.rejects(()=>maintenance.runBatch({candidates:[{id:f.id}]},f.options),/运行|停止|启动/);
  assert.equal(digest(f.path),hash); assert.equal(existsSync(f.backup),false);
});
test('取得维护锁后发现未完成上传，拒绝备份和替换',async t=>{
  const f=fixture(t,{audio:0}),hash=digest(f.path),store=openStore(f.data);
  store.beginVideo({originalName:'pending.mp4',expectedSize:100});store.close();
  await assert.rejects(()=>maintenance.runBatch({candidates:[{id:f.id}]},f.options),/未完成上传/);
  assert.equal(existsSync(f.backup),false);assert.equal(digest(f.path),hash);
});
test('逐项空间检查拒绝时原件不变且留有可恢复状态',async t=>{
  const f=fixture(t,{audio:0}),hash=digest(f.path);
  await assert.rejects(()=>maintenance.runBatch({candidates:[{id:f.id}]},f.options,{beforeItem(){throw new Error('工作与恢复空间不足');}}),/空间不足/);
  assert.equal(digest(f.path),hash);assert.ok(existsSync(join(f.data,'.video-maintenance.json')));
  await maintenance.recoverBatch({data:f.data,backup:f.backup});assert.equal(digest(f.path),hash);
});
test('坏文件失败不阻止后续合成文件，完成标记阻止重复压缩', async t => {
  const f=fixture(t,{audio:0}), badId=randomUUID(), store=openStore(f.data);
  // 使用正常入库流程建立一条坏媒体记录，测试工具识别而不删除。
  const bad=store.beginVideo({originalName:'bad.mp4',expectedSize:3}); writeFileSync(store.videoPath(bad.id),'bad'); store.completeUpload(bad.id); store.close();
  const result=await maintenance.runBatch({candidates:[{id:bad.id},{id:f.id}]},f.options);
  assert.deepEqual(result.results.map(r=>r.status),['failed','replaced']); assert.equal(readFileSync(join(f.data,'videos',bad.id),'utf8'),'bad');
  const hash=digest(f.path);
  const rerun=await maintenance.runBatch({candidates:[{id:f.id}]},{...f.options,backup:join(f.dir,'backup2'),encoder:'libx264'});
  assert.equal(rerun.results[0].status,'skipped'); assert.equal(digest(f.path),hash);
});
test('产物只生成库外文件，路径穿越和探测失败均作为单项失败', async t => {
  const f=fixture(t,{audio:0}), hash=digest(f.path);
  const invalid=await transcodeOne({id:'../escape',videosDir:join(f.data,'videos'),outputPath:join(f.dir,'out.mp4')}); assert.equal(invalid.status,'failed');
  const badId=randomUUID(); writeFileSync(join(f.data,'videos',badId),'bad');
  const bad=await transcodeOne({id:badId,videosDir:join(f.data,'videos'),outputPath:join(f.dir,'out.mp4')}); assert.equal(bad.status,'failed');
  const produced=await transcodeOne({id:f.id,videosDir:join(f.data,'videos'),outputPath:join(f.dir,'out.mp4'),allowOversize:true}); assert.equal(produced.status,'produced',produced.reason);
  assert.equal(digest(f.path),hash);
});
for (const phase of ['prepared','file-replaced','before-db-commit','metadata-committed']) {
  test(`进程在 ${phase} 直接退出后，服务被保护且恢复原件和元数据`,async t=>{
    const f=fixture(t,{audio:0}), hash=digest(f.path);
    assert.throws(()=>execFileSync(process.execPath,[fileURLToPath(new URL('./helpers/transcode-crash.mjs',import.meta.url)),f.data,f.backup,f.id,phase],{stdio:'pipe',windowsHide:true}),error=>error.status===86);
    const {createApp}=await import('../src/server.mjs'); assert.throws(()=>createApp({dataDir:f.data,port:0}),/维护|恢复/);
    await assert.rejects(()=>maintenance.runBatch({candidates:[{id:f.id}]},{...f.options,backup:join(f.dir,'other-backup')}),/恢复/);
    await maintenance.recoverBatch({data:f.data,backup:f.backup}); assert.equal(digest(f.path),hash);
    assert.equal(row(f.data,f.id).size,statSync(f.path).size); assert.equal(row(f.data,f.id).contentHash,hash);
    assert.equal(existsSync(join(f.data,'.video-maintenance.json')),false);
  });
}
test('rename 被拒绝时不覆盖原件，恢复后可重试',async t=>{
  const f=fixture(t,{audio:0}),hash=digest(f.path);
  await assert.rejects(()=>maintenance.runBatch({candidates:[{id:f.id}]},f.options,{rename(){throw new Error('模拟文件占用');}}),/文件占用/);
  assert.equal(digest(f.path),hash); assert.ok(existsSync(join(f.data,'.video-maintenance.json')));
  await maintenance.recoverBatch({data:f.data,backup:f.backup}); assert.equal(digest(f.path),hash);
});
test('恢复拒绝覆盖后来变化的文件或损坏的备份',async t=>{
  const f=fixture(t,{audio:0}); await maintenance.runBatch({candidates:[{id:f.id}]},f.options);
  writeFileSync(f.path,'后来被替换的新内容');
  await assert.rejects(()=>maintenance.recoverBatch({data:f.data,backup:f.backup}),/后来已变化/);
  assert.equal(readFileSync(f.path,'utf8'),'后来被替换的新内容');
  writeFileSync(join(f.backup,'data','videos',f.id),'坏备份');
  await assert.rejects(()=>maintenance.recoverBatch({data:f.data,backup:f.backup}),/备份摘要/);
});
test('低收益不替换；无音轨输入正常，默认超过1920也不缩放',async t=>{
  const f=fixture(t,{audio:0,width:128,height:1940}),hash=digest(f.path);
  const result=await maintenance.runBatch({candidates:[{id:f.id}]},{...f.options,minSaving:0.999});
  assert.equal(result.results[0].status,'kept'); assert.equal(digest(f.path),hash);
  const out=join(f.dir,'large.mp4'),pilot=await transcodeOne({id:f.id,videosDir:join(f.data,'videos'),outputPath:out,allowOversize:true});
  assert.equal(pilot.status,'produced',pilot.reason); assert.equal(pilot.afterInfo.height,1940); assert.equal(pilot.afterInfo.audioStreams,0);
});
test('库内备份与无效数值参数立即拒绝',async t=>{
  const f=fixture(t,{audio:0});
  await assert.rejects(()=>maintenance.runBatch({candidates:[{id:f.id}]},{...f.options,backup:join(f.data,'backup')}),/库外/);
  for(const options of [{top:NaN},{crf:NaN},{minSaving:-1},{concurrency:2},{encoder:'unknown'}])
    await assert.rejects(()=>maintenance.runBatch({candidates:[{id:f.id}]},{...f.options,...options}),/无效|整数|concurrency/);
  assert.equal(existsSync(f.backup),false);
});
test('目录联接不能绕过库外备份边界',async t=>{
  const f=fixture(t,{audio:0}),alias=join(f.dir,'alias');symlinkSync(f.data,alias,'junction');
  await assert.rejects(()=>maintenance.runBatch({candidates:[{id:f.id}]},{...f.options,backup:join(alias,'backup')}),/链接/);
  assert.equal(existsSync(join(f.data,'backup')),false);
});
test('恢复在文件恢复后中断仍可再次安全完成',async t=>{
  const f=fixture(t,{audio:0}),hash=digest(f.path);await maintenance.runBatch({candidates:[{id:f.id}]},f.options);
  await assert.rejects(()=>maintenance.recoverBatch({data:f.data,backup:f.backup},{phase(){throw new Error('模拟恢复中断');}}),/恢复中断/);
  assert.equal(digest(f.path),hash);assert.equal(existsSync(join(f.data,'.video-maintenance.json')),true);
  await maintenance.recoverBatch({data:f.data,backup:f.backup});assert.equal(row(f.data,f.id).contentHash,hash);
});
test('libx264 模式的内容标记也能阻止二次有损压缩',async t=>{
  const f=fixture(t,{audio:0});const first=await maintenance.runBatch({candidates:[{id:f.id}]},{...f.options,encoder:'libx264'});
  assert.equal(first.results[0].status,'replaced');const hash=digest(f.path);
  const second=await maintenance.runBatch({candidates:[{id:f.id}]},{...f.options,encoder:'libx264',backup:join(f.dir,'second')});
  assert.equal(second.results[0].status,'skipped');assert.equal(digest(f.path),hash);
});
test('CLI执行与恢复全链路使用合成库',async t=>{
  const f=fixture(t,{audio:0}),hash=digest(f.path),report=join(f.dir,'report.json');writeFileSync(report,JSON.stringify({candidates:[{id:f.id}]}));
  const cli=fileURLToPath(new URL('../scripts/transcode-batch.mjs',import.meta.url));
  const output=execFileSync(process.execPath,[cli,'--data',f.data,'--report',report,'--apply','--backup',f.backup,'--min-saving','0'],{encoding:'utf8',windowsHide:true});
  assert.match(output,/替换 1 个/);assert.notEqual(digest(f.path),hash);
  const recovered=execFileSync(process.execPath,[cli,'--data',f.data,'--recover','--backup',f.backup],{encoding:'utf8',windowsHide:true});
  assert.match(recovered,/已恢复 1 个/);assert.equal(digest(f.path),hash);
});
test('并发pilot同目标仅一个成功，既有产物不会被覆盖',async t=>{
  const f=fixture(t,{audio:0}),out=join(f.dir,'concurrent.mp4');
  const options={id:f.id,videosDir:join(f.data,'videos'),outputPath:out,allowOversize:true};
  const results=await Promise.all([transcodeOne({...options,crf:24}),transcodeOne({...options,crf:32})]);
  assert.equal(results.filter(r=>r.status==='produced').length,1);assert.equal(results.filter(r=>r.status==='failed').length,1);
  const hash=digest(out);const again=await transcodeOne(options);assert.equal(again.status,'failed');assert.equal(digest(out),hash);
});
test('恢复拒绝temp联接，库外哨兵及文件树不变',async t=>{
  const f=fixture(t,{audio:0});await maintenance.runBatch({candidates:[{id:f.id}]},f.options);
  const outside=join(f.dir,'outside');mkdirSync(outside);writeFileSync(join(outside,'sentinel'),'keep');
  rmSync(join(f.data,'temp'),{recursive:true});symlinkSync(outside,join(f.data,'temp'),'junction');
  await assert.rejects(()=>maintenance.recoverBatch({data:f.data,backup:f.backup}),/链接/);
  assert.equal(readFileSync(join(outside,'sentinel'),'utf8'),'keep');
  assert.equal(existsSync(join(outside,`compression-${JSON.parse(readFileSync(join(f.backup,'manifest.json'))).runId}`)),false);
});
test('错误库恢复在拒绝之前不创建维护表或修改业务数据',async t=>{
  const f=fixture(t,{audio:0});await maintenance.runBatch({candidates:[{id:f.id}]},f.options);
  const db=new DatabaseSync(join(f.data,'library.sqlite'));db.exec('DROP TABLE video_maintenance_identity; DROP TABLE video_compressions;');
  const before=JSON.stringify(db.prepare('SELECT * FROM sqlite_master').all()),video=JSON.stringify(db.prepare('SELECT * FROM videos').all());db.close();
  await assert.rejects(()=>maintenance.recoverBatch({data:f.data,backup:f.backup}),/不是原视频库/);
  const after=new DatabaseSync(join(f.data,'library.sqlite'));try{assert.equal(JSON.stringify(after.prepare('SELECT * FROM sqlite_master').all()),before);assert.equal(JSON.stringify(after.prepare('SELECT * FROM videos').all()),video);}finally{after.close();}
});
test('数据库路径目录联接不能被恢复入口写入',async t=>{
  const f=fixture(t,{audio:0});await maintenance.runBatch({candidates:[{id:f.id}]},f.options);
  const outsideDir=join(f.dir,'other-database');mkdirSync(outsideDir);const outside=join(outsideDir,'library.sqlite');writeFileSync(outside,readFileSync(join(f.data,'library.sqlite')));
  rmSync(join(f.data,'library.sqlite'));symlinkSync(outsideDir,join(f.data,'library.sqlite'),'junction');const hash=digest(outside);
  await assert.rejects(()=>maintenance.recoverBatch({data:f.data,backup:f.backup}),/链接/);assert.equal(digest(outside),hash);
});
for(const phase of ['restore-file','restore-metadata'])test(`两个视频恢复在 ${phase} 进程退出后可完整重试`,async t=>{
  const f=fixture(t,{audio:0}),store=openStore(f.data),bytes=readFileSync(f.path);
  const second=store.beginVideo({originalName:'second.mp4',expectedSize:bytes.length});writeFileSync(store.videoPath(second.id),bytes);store.completeUpload(second.id);store.updateVideo(second.id,{title:'第二条',progress:1,duration:2});store.close();
  const paths=[f.path,join(f.data,'videos',second.id)],hashes=paths.map(digest);
  await maintenance.runBatch({candidates:[{id:f.id},{id:second.id}]},f.options);
  assert.throws(()=>execFileSync(process.execPath,[fileURLToPath(new URL('./helpers/transcode-crash.mjs',import.meta.url)),f.data,f.backup,f.id,phase],{stdio:'pipe',windowsHide:true}),error=>error.status===86);
  const {createApp}=await import('../src/server.mjs');assert.throws(()=>createApp({dataDir:f.data,port:0}),/维护|恢复/);
  await maintenance.recoverBatch({data:f.data,backup:f.backup});assert.deepEqual(paths.map(digest),hashes);
  for(const [index,id]of [f.id,second.id].entries()){const video=row(f.data,id),st=statSync(paths[index]);assert.equal(video.size,st.size);assert.equal(video.contentHash,hashes[index]);assert.equal(video.hashMtime,st.mtimeMs);assert.equal(video.progress,1);}
  assert.equal(row(f.data,second.id).title,'第二条');assert.equal(existsSync(join(f.data,'.video-maintenance.json')),false);
  const db=new DatabaseSync(join(f.data,'library.sqlite'));try{assert.equal(db.prepare('SELECT count(*) AS n FROM video_compressions').get().n,0);}finally{db.close();}
});

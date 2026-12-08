import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync, rmSync, renameSync, cpSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../src/store.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'video-store-'));
  let store = openStore(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, get store() { return store; }, restart() { store.close(); store = openStore(dir); } };
}
function video(store, meta = {}) {
  const v = store.beginVideo({ originalName: '原片.webm', expectedSize: 4, ...meta });
  writeFileSync(store.tempPath(v.id), 'test');
  renameSync(store.tempPath(v.id), store.videoPath(v.id));
  return store.completeUpload(v.id);
}

test('video details, favorites and progress survive reopening the database', t => {
  const f = fixture(t);
  const v = video(f.store, { title: '星空', tags: ['旅行'] });
  f.store.updateVideo(v.id, { favorite: true, duration: 90, progress: 25 });
  f.restart();
  assert.equal(f.store.getVideo(v.id).title, '星空');
  assert.equal(f.store.getVideo(v.id).favorite, true);
  assert.equal(f.store.getVideo(v.id).progress, 25);
  assert.deepEqual(f.store.getVideo(v.id).tags, ['旅行']);
});

test('search matches Chinese tags and treats percent and underscore literally', t => {
  const { store } = fixture(t);
  video(store, { title: '100%_旅途', tags: ['海边'] });
  video(store, { title: '另一个视频' });
  assert.equal(store.list({ q: '海边' }).total, 1);
  assert.equal(store.list({ q: '%_' }).total, 1);
  assert.equal(store.list({ q: 'another' }).total, 0);
});

test('deleting a group moves videos to ungrouped without deleting their files', t => {
  const { store } = fixture(t);
  const g = store.createGroup('旅行');
  const v = video(store, { groupId: g.id });
  store.deleteGroup(g.id);
  assert.equal(store.getVideo(v.id).groupId, null);
  assert.equal(existsSync(store.videoPath(v.id)), true);
});

test('startup completes a landed file and clears unfinished or empty upload records', t => {
  const f = fixture(t);
  const landed = f.store.beginVideo({ originalName: 'a.mp4', expectedSize: 4 });
  writeFileSync(f.store.videoPath(landed.id), 'test');
  const partial = f.store.beginVideo({ originalName: 'b.mp4', expectedSize: 4 });
  writeFileSync(f.store.tempPath(partial.id), 'te');
  f.store.beginVideo({ originalName: 'c.mp4', expectedSize: 4 });
  const partialPath = f.store.tempPath(partial.id);
  f.restart();
  assert.equal(f.store.list({}).total, 1);
  assert.equal(f.store.getVideo(landed.id).state, 'ready');
  assert.equal(existsSync(partialPath), false);
});

test('startup retries a deletion and marks missing ready files unavailable', t => {
  const f = fixture(t);
  const deleting = video(f.store);
  const missing = video(f.store);
  f.store.close();
  const db = new DatabaseSync(join(f.dir, 'library.sqlite'));
  db.prepare("UPDATE videos SET state='deleting' WHERE id=?").run(deleting.id);
  db.close();
  rmSync(f.store.videoPath(missing.id));
  f.restart();
  assert.equal(f.store.list({}).total, 1);
  assert.equal(f.store.getVideo(missing.id).missing, true);
  assert.equal(existsSync(f.store.videoPath(deleting.id)), false);
});

test('invalid group and path identifiers cannot modify files outside the library', t => {
  const { store } = fixture(t);
  assert.throws(() => store.videoPath('../secret'), /编号/);
  assert.throws(() => store.beginVideo({ originalName: 'x', expectedSize: 1, groupId: 'nope' }), /分组/);
  const v = video(store);
  assert.throws(() => store.updateVideo(v.id, { duration: -4 }), /时长/);
});

test('closed complete data directory restores in a different location', t => {
  const f = fixture(t);
  const v = video(f.store, { title: '备份视频' });
  f.store.close();
  const restoreDir = mkdtempSync(join(tmpdir(), 'video-restore-'));
  t.after(() => rmSync(restoreDir, { recursive: true, force: true }));
  cpSync(f.dir, restoreDir, { recursive: true });
  const restored = openStore(restoreDir);
  assert.equal(restored.getVideo(v.id).title, '备份视频');
  assert.equal(existsSync(restored.videoPath(v.id)), true);
  restored.close();
});

test('pending deletion remains visible and can be retried after a file removal failure',t=>{
  const f=fixture(t);const v=video(f.store);const path=f.store.videoPath(v.id);
  rmSync(path); // A directory at the target gives a deterministic real filesystem removal error.
  mkdirSync(path);writeFileSync(join(path,'occupied'),'locked');
  assert.throws(()=>f.store.deleteVideo(v.id));
  f.restart();
  assert.equal(f.store.warnings.length,1);
  assert.equal(f.store.list({}).items[0]?.state,'deleting');
  rmSync(path,{recursive:true});
  f.store.deleteVideo(v.id);
  assert.equal(f.store.list({}).total,0);
});

test('search matches raw quotes and backslashes in tags without matching JSON syntax',t=>{
  const {store}=fixture(t);video(store,{title:'plain',originalName:'plain.mp4',tags:['a"b','c\\d']});
  video(store,{title:'second',originalName:'second.mp4',tags:['ordinary']});
  assert.equal(store.list({q:'a"b'}).total,1);
  assert.equal(store.list({q:'c\\d'}).total,1);
  assert.equal(store.list({q:'"'}).total,1);
});


test('video dimensions survive reopen and unrelated edits, including list results',t=>{
 const f=fixture(t),v=video(f.store);assert.equal(f.store.getVideo(v.id).width,null);
 f.store.updateVideo(v.id,{width:1080,height:1920});f.store.updateVideo(v.id,{title:'保留尺寸'});f.restart();
 assert.equal(f.store.getVideo(v.id).width,1080);assert.equal(f.store.getVideo(v.id).height,1920);
 assert.equal(f.store.list({}).items[0].height,1920);
});

test('invalid or incomplete dimensions reject the entire edit atomically',t=>{
 const {store}=fixture(t),v=video(store,{title:'原标题'});store.updateVideo(v.id,{width:640,height:360});
 for(const patch of [{width:0,height:360},{width:1.5,height:360},{width:'640',height:360},{width:Infinity,height:360},{width:100001,height:360},{width:640},{height:360},{width:640,height:null}]){
  assert.throws(()=>store.updateVideo(v.id,{title:'不应保存',...patch}),e=>e.status===400);
  assert.equal(store.getVideo(v.id).title,'原标题');assert.equal(store.getVideo(v.id).width,640);assert.equal(store.getVideo(v.id).height,360);
 }
});

test('legacy and partially migrated video tables acquire dimensions idempotently',t=>{
 for(const partial of [false,true]){
  const f=fixture(t),v=video(f.store,{title:'旧视频'});f.store.close();const db=new DatabaseSync(join(f.dir,'library.sqlite'));
  const names=db.prepare('PRAGMA table_info(videos)').all().map(c=>c.name);
  if(names.includes('height'))db.exec('ALTER TABLE videos DROP COLUMN height');
  if(partial){if(!names.includes('width'))db.exec('ALTER TABLE videos ADD COLUMN width INTEGER');db.prepare('UPDATE videos SET width=640 WHERE id=?').run(v.id);}
  else if(names.includes('width'))db.exec('ALTER TABLE videos DROP COLUMN width');
  db.close();f.restart();f.restart();const row=f.store.getVideo(v.id);
  assert.equal(row.width,partial?640:null);assert.equal(row.height,null);assert.equal(row.title,'旧视频');
 }
});

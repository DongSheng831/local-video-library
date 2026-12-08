import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {openStore} from '../src/store.mjs';

function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'classification-synthetic-'));let store=openStore(dir);
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  return {dir,get store(){return store;},restart(){store.close();store=openStore(dir);}};
}
function video(store,meta={}){const v=store.beginVideo({originalName:'example.webm',expectedSize:4,...meta});writeFileSync(store.videoPath(v.id),'test');return store.completeUpload(v.id);}
const rule=(groupId,keywords=['旅行'],field='filename')=>({groupId,keywords,field,enabled:true});
const save=(store,rules,applyToNewUploads=false)=>store.classification.save({rules,applyToNewUploads});
const conflict=fn=>assert.throws(fn,e=>e.status===409);

test('literal any-keyword matching ignores case and uses actual tags, with conflicts skipped',t=>{
  const {store}=fixture(t),a=store.createGroup('旅行'),b=store.createGroup('学习');
  const one=video(store,{originalName:'TRAVEL_100%_.webm'}),two=video(store,{originalName:'旅行_教程.webm'}),three=video(store,{tags:['a"b\\c']});
  save(store,[rule(a.id,['travel','%_']),rule(a.id,['100']),rule(a.id,['旅行']),rule(b.id,['教程']),rule(b.id,['a"b\\c'],'tags')]);
  const p=store.classification.preview({scope:'ungrouped'});
  assert.equal(p.changed,2);assert.equal(p.conflicts,1);assert.equal(p.unmatched,0);
  assert.equal(store.getVideo(one.id).groupId,null,'preview must not move data');
  assert.equal(store.classification.apply(p.token).moved,2);
  assert.equal(store.getVideo(one.id).groupId,a.id);assert.equal(store.getVideo(two.id).groupId,null);assert.equal(store.getVideo(three.id).groupId,b.id);
});

test('default ungrouped scope protects manual groups and whole-library preview exceeds pagination',t=>{
  const {store}=fixture(t),target=store.createGroup('目标'),manual=store.createGroup('人工');
  for(let i=0;i<150;i++)video(store,{originalName:`旅行_${i}.webm`});
  const kept=video(store,{originalName:'旅行_manual.webm',groupId:manual.id});save(store,[rule(target.id)]);
  const p=store.classification.preview({});assert.equal(p.changed,150);assert.equal(p.samples.length,50);assert.equal(p.excludedGrouped,1);
  assert.equal(store.classification.apply(p.token).moved,150);assert.equal(store.getVideo(kept.id).groupId,manual.id);
  const all=store.classification.preview({scope:'all'});assert.equal(all.changed,1);assert.equal(all.unchanged,150);
});

test('preview replacement, expiry and consumption reject stale or replayed execution',t=>{
  const {store}=fixture(t),g=store.createGroup('目标');video(store,{originalName:'旅行.webm'});save(store,[rule(g.id)]);
  const first=store.classification.preview({}),second=store.classification.preview({});conflict(()=>store.classification.apply(first.token));
  conflict(()=>store.classification.apply(second.token,second.expiresAt+1));assert.equal(store.stats().ungrouped,1);
  const third=store.classification.preview({});store.classification.apply(third.token);conflict(()=>store.classification.apply(third.token));
  const db=new DatabaseSync(join(store.root,'library.sqlite'));assert.equal(db.prepare('SELECT COUNT(*) AS n FROM classification_previews').get().n,0);db.close();
});

test('changed metadata or rules reject a preview atomically; newer uploads are outside snapshot',t=>{
  const {store}=fixture(t),g=store.createGroup('目标'),a=video(store,{originalName:'旅行_a.webm'}),b=video(store,{originalName:'旅行_b.webm'});
  save(store,[rule(g.id)]);const p=store.classification.preview({});store.updateVideo(b.id,{title:'changed'});
  conflict(()=>store.classification.apply(p.token));assert.equal(store.getVideo(a.id).groupId,null);
  const fresh=store.classification.preview({});const later=video(store,{originalName:'旅行_later.webm'});store.classification.apply(fresh.token);assert.equal(store.getVideo(later.id).groupId,null);
  const obsolete=store.classification.preview({});save(store,[rule(g.id,['later'])]);conflict(()=>store.classification.apply(obsolete.token));
});

test('group revisions prevent undo after a manual move away and back; unrelated progress remains undoable',t=>{
  const {store}=fixture(t),target=store.createGroup('目标'),other=store.createGroup('另组');
  const a=video(store,{originalName:'旅行_a.webm'}),b=video(store,{originalName:'旅行_b.webm'}),c=video(store,{originalName:'旅行_c.webm'});
  save(store,[rule(target.id)]);const batch=store.classification.apply(store.classification.preview({}).token);
  store.moveVideos([a.id],other.id);store.updateVideo(a.id,{groupId:target.id});store.updateVideo(b.id,{progress:2});store.deleteVideo(c.id);
  const result=store.classification.undo(batch.batchId);assert.equal(result.restored,1);assert.equal(result.skipped,2);
  assert.equal(store.getVideo(a.id).groupId,target.id);assert.equal(store.getVideo(b.id).groupId,null);conflict(()=>store.classification.undo(batch.batchId));
});

test('undo skips a deleted source group and next batch replaces previous undo record',t=>{
  const {store}=fixture(t),source=store.createGroup('原组'),target=store.createGroup('目标');const a=video(store,{originalName:'旅行.webm',groupId:source.id});
  save(store,[rule(target.id)]);const first=store.classification.apply(store.classification.preview({scope:'all'}).token);store.deleteGroup(source.id);
  assert.equal(store.classification.undo(first.batchId).skipped,1);assert.equal(store.getVideo(a.id).groupId,target.id);
  store.updateVideo(a.id,{groupId:null});const next=store.classification.apply(store.classification.preview({}).token);conflict(()=>store.classification.undo(first.batchId));
  assert.equal(store.classification.get().lastBatch.id,next.batchId);
});

test('rules persist; new uploads classify only when enabled, preserve explicit groups and survive recovery',t=>{
  const f=fixture(t),g=f.store.createGroup('自动'),manual=f.store.createGroup('人工');save(f.store,[rule(g.id)],true);f.restart();
  assert.equal(f.store.classification.get().applyToNewUploads,true);
  assert.equal(video(f.store,{originalName:'旅行.webm'}).groupId,g.id);
  assert.equal(video(f.store,{originalName:'旅行_manual.webm',groupId:manual.id}).groupId,manual.id);
  const pending=f.store.beginVideo({originalName:'旅行_recovered.webm',expectedSize:4});writeFileSync(f.store.videoPath(pending.id),'test');f.restart();assert.equal(f.store.getVideo(pending.id).groupId,g.id);
  const revision=f.store.getVideo(pending.id).groupRevision;f.restart();assert.equal(f.store.getVideo(pending.id).groupRevision,revision);
  f.store.deleteGroup(g.id);assert.equal(f.store.classification.get().rules.length,0);assert.equal(video(f.store,{originalName:'旅行_after_delete.webm'}).groupId,null);
});

test('automatic classification failure does not turn a completed upload into a failed upload',t=>{
  const {store}=fixture(t),g=store.createGroup('自动');save(store,[rule(g.id)],true);
  const db=new DatabaseSync(join(store.root,'library.sqlite'));db.prepare('UPDATE classification_rules SET keywords=?').run('invalid-json');db.close();
  const v=video(store,{originalName:'旅行.webm'});assert.equal(v.state,'ready');assert.equal(v.groupId,null);assert.match(v.classificationWarning,/文件已保存/);
});

test('startup recovery reports classification warnings while preserving the complete file',t=>{
  const f=fixture(t),g=f.store.createGroup('自动');save(f.store,[rule(g.id)],true);
  const db=new DatabaseSync(join(f.dir,'library.sqlite'));db.prepare('UPDATE classification_rules SET keywords=?').run('invalid-json');db.close();
  const pending=f.store.beginVideo({originalName:'旅行恢复示例.webm',expectedSize:4});writeFileSync(f.store.videoPath(pending.id),'test');f.restart();
  assert.equal(f.store.getVideo(pending.id).state,'ready');assert.ok(f.store.warnings.some(w=>w.id===pending.id&&w.kind==='classification'&&/文件已保存/.test(w.message)));
});

test('classification apply rolls back all moves on a database failure',t=>{
  const {store}=fixture(t),g=store.createGroup('目标');const a=video(store,{originalName:'旅行_a.webm'}),b=video(store,{originalName:'旅行_b.webm'});save(store,[rule(g.id)]);const p=store.classification.preview({});
  const db=new DatabaseSync(join(store.root,'library.sqlite'));db.exec(`CREATE TRIGGER reject_move BEFORE UPDATE OF groupId ON videos WHEN OLD.id='${b.id}' BEGIN SELECT RAISE(ABORT,'synthetic failure'); END`);
  assert.throws(()=>store.classification.apply(p.token));assert.equal(store.getVideo(a.id).groupId,null);assert.equal(store.getVideo(b.id).groupId,null);
  db.exec('DROP TRIGGER reject_move');db.close();assert.equal(store.classification.apply(p.token).moved,2);
});

test('synthetic old database migration is idempotent and preserves metadata and grouping',t=>{
  const f=fixture(t),g=f.store.createGroup('保留'),v=video(f.store,{title:'旧标题',tags:['旧标签'],groupId:g.id});f.store.close();
  const db=new DatabaseSync(join(f.dir,'library.sqlite'));db.exec('ALTER TABLE videos DROP COLUMN groupRevision');db.close();f.restart();f.restart();
  assert.equal(f.store.getVideo(v.id).title,'旧标题');assert.deepEqual(f.store.getVideo(v.id).tags,['旧标签']);assert.equal(f.store.getVideo(v.id).groupId,g.id);assert.equal(f.store.getVideo(v.id).groupRevision,0);
});

test('invalid rules and disabled-only previews are rejected without replacing saved settings',t=>{
  const {store}=fixture(t),g=store.createGroup('目标');save(store,[rule(g.id)]);
  assert.throws(()=>save(store,[rule(g.id,[])]),e=>e.status===400);assert.throws(()=>save(store,[rule(g.id,['x'],'unknown')]),e=>e.status===400);
  assert.throws(()=>save(store,[rule(randomUUID())]),e=>e.status===400);assert.equal(store.classification.get().rules.length,1);
  save(store,[{...rule(g.id),enabled:false}]);assert.throws(()=>store.classification.preview({}),e=>e.status===400);
});

test('large synthetic metadata preview has bounded response and records measured cost',t=>{
  const {store}=fixture(t),g=store.createGroup('目标'),db=new DatabaseSync(join(store.root,'library.sqlite'));
  const insert=db.prepare("INSERT INTO videos(id,title,originalName,state,expectedSize,size,createdAt) VALUES(?,?,?,'ready',0,0,?)");db.exec('BEGIN');
  for(let i=0;i<20000;i++)insert.run(randomUUID(),`合成旅行${i}`,`synthetic_${i}.webm`,i);db.exec('COMMIT');db.close();
  save(store,[rule(g.id,['合成旅行'],'title')]);const start=performance.now(),p=store.classification.preview({});const elapsed=performance.now()-start;
  assert.equal(p.changed,20000);assert.equal(p.samples.length,50);assert.ok(JSON.stringify(p).length<50000);t.diagnostic(`20,000 synthetic metadata rows, one rule: ${Math.round(elapsed)} ms; no media files read`);
  const rules=Array.from({length:100},(_,i)=>rule(g.id,Array.from({length:10},(_,j)=>`missing-${i}-${j}`),'title'));
  rules[99].keywords[9]='合成旅行';save(store,rules);const heavyStart=performance.now(),heavy=store.classification.preview({});
  assert.equal(heavy.changed,20000);t.diagnostic(`20,000 synthetic rows, 100 rules × 10 keywords: ${Math.round(performance.now()-heavyStart)} ms`);
});

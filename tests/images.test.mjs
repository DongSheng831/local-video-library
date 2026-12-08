import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../src/store.mjs';
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=','base64');
function fixture(t){const dir=mkdtempSync(join(tmpdir(),'images-store-'));let s=openStore(dir);t.after(()=>{s.close();rmSync(dir,{recursive:true,force:true});});return {get s(){return s;},restart(){s.close();s=openStore(dir);},add(name='合成.png'){const row=s.images.begin({originalName:name,expectedSize:png.length});writeFileSync(s.images.filePath(row.id),png);return s.images.completeUpload(row.id);}};}
test('images preserve originals, have separate statistics, and never run video classification',t=>{
 const f=fixture(t),g=f.s.createGroup('图');f.s.classification.save({rules:[{field:'filename',keywords:['合成'],groupId:g.id,enabled:true}],applyToNewUploads:true});
 const a=f.add();assert.equal(a.mime,'image/png');assert.deepEqual(readFileSync(f.s.images.filePath(a.id)),png);assert.equal(f.s.stats().total,0);assert.equal(f.s.images.stats().total,1);
 assert.throws(()=>f.s.getVideo(a.id),{status:404});assert.throws(()=>f.s.images.update(a.id,{width:1e100}),{status:400});
 f.restart();assert.equal(f.s.images.get(a.id).state,'ready');f.s.images.delete(a.id);assert.equal(existsSync(f.s.images.filePath(a.id)),false);
});
test('recovery promotes only correct size raster originals and discards invalid landed uploads',t=>{
 const f=fixture(t),a=f.s.images.begin({originalName:'ok.png',expectedSize:png.length}),b=f.s.images.begin({originalName:'spoof.png',expectedSize:12}),c=f.s.images.begin({originalName:'partial.png',expectedSize:100});
 writeFileSync(f.s.images.filePath(a.id),png);writeFileSync(f.s.images.filePath(b.id),'<svg></svg> ');writeFileSync(f.s.images.tempPath(c.id),'short');
 f.restart();assert.equal(f.s.images.get(a.id).state,'ready');assert.throws(()=>f.s.images.get(b.id),{status:404});assert.throws(()=>f.s.images.get(c.id),{status:404});assert.equal(existsSync(f.s.images.tempPath(c.id)),false);
});
test('stable navigation matches paginated order for 25 images, ties, search, sort and deletion',t=>{
 const f=fixture(t);for(let i=0;i<25;i++)f.add(`合成${String(i).padStart(2,'0')}.png`);
 for(const sort of ['newest','oldest','title']){
  const all=[1,2,3].flatMap(page=>f.s.images.list({sort,page,limit:12}).items);
  assert.equal(new Set(all.map(x=>x.id)).size,25);
  for(let i=0;i<all.length;i++){const n=f.s.images.neighbors(all[i].id,{sort,limit:12});assert.equal(n.position,i+1);assert.equal(n.page,Math.floor(i/12)+1);assert.equal(n.previous?.id,all[i-1]?.id);assert.equal(n.next?.id,all[i+1]?.id);}
 }
 const found=f.s.images.list({q:'合成01',sort:'title'});assert.equal(found.total,1);assert.equal(f.s.images.neighbors(found.items[0].id,{q:'合成01'}).next,null);
 f.s.images.delete(found.items[0].id);assert.equal(f.s.images.list().total,24);
});
test('missing originals and blocked deletion remain visible and retry on restart',t=>{
 const f=fixture(t),a=f.add(),path=f.s.images.filePath(a.id);rmSync(path);assert.equal(f.s.images.get(a.id).missing,true);mkdirSync(path);assert.throws(()=>f.s.images.delete(a.id));assert.equal(f.s.images.list().items[0].state,'deleting');
 f.restart();assert.equal(f.s.images.warnings.length,1);rmSync(path,{recursive:true});f.restart();assert.equal(f.s.images.list().total,0);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {request} from 'node:http';
import {Writable} from 'node:stream';
import { createApp } from '../src/server.mjs';
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=','base64');
async function fixture(t,options={}){const dir=mkdtempSync(join(tmpdir(),'images-http-')),app=createApp({dataDir:dir,port:0,...options});await app.start();t.after(async()=>{await app.close();rmSync(dir,{recursive:true,force:true});});
 const page=await fetch(app.origin+'/images');assert.equal(page.status,200);const cookie=page.headers.get('set-cookie').split(';')[0],token=(await(await fetch(app.origin+'/api/session',{headers:{cookie}})).json()).token;
 return {dir,app,cookie,token,async call(path,method='GET',body,extra={}){const headers={cookie,...(method==='GET'||method==='HEAD'?{}:{origin:app.origin,'x-library-token':token}),...extra};if(body&&!(body instanceof Uint8Array)){body=JSON.stringify(body);headers['content-type']='application/json';}return fetch(app.origin+path,{method,body,headers});},async upload(body=png,name='合成.png'){const row=await(await this.call('/api/images','POST',{originalName:name,expectedSize:body.length})).json();const result=await this.call(`/api/images/${row.id}/file`,'PUT',body);return {row,result};}};
}
test('standalone page establishes session; originals keep bytes and trusted MIME with independent APIs',async t=>{
 const f=await fixture(t),{row,result}=await f.upload(png,'伪装.html');assert.equal(result.status,200);
 const image=await result.json();assert.equal(image.mime,'image/png');const res=await f.call('/image-media/'+row.id);assert.deepEqual(Buffer.from(await res.arrayBuffer()),png);assert.equal(res.headers.get('content-type'),'image/png');
 assert.equal((await f.call('/image-media/'+row.id,'HEAD')).headers.get('content-length'),String(png.length));
 assert.equal((await f.call('/api/videos/'+row.id)).status,404);assert.equal((await(await f.call('/api/library')).json()).stats.total,0);
 assert.equal((await(await f.call('/api/image-library')).json()).stats.total,1);
 assert.equal((await f.call(`/api/images/${row.id}/file`,'PUT',png)).status,409);
 assert.equal((await f.call(`/api/images/${row.id}/thumbnail`,'PUT',png)).status,200);
 assert.equal((await f.call('/image-thumbnails/'+row.id)).status,200);
 assert.match((await f.call('/image-media/'+row.id+'?download=1')).headers.get('content-disposition'),/^attachment/);
 assert.equal((await f.call('/api/images/'+row.id,'DELETE')).status,200);assert.equal((await f.call('/image-media/'+row.id)).status,404);
});
test('image reads and writes retain session, same-origin and token protections',async t=>{
 const f=await fixture(t),{row}=await f.upload();for(const path of ['/api/images','/api/image-library','/api/images/'+row.id+'/neighbors','/image-media/'+row.id]){
 assert.equal((await fetch(f.app.origin+path)).status,401);assert.equal((await f.call(path,'GET',undefined,{'sec-fetch-site':'cross-site'})).status,403);}
 assert.equal((await f.call('/api/images','POST',{originalName:'x',expectedSize:3},{origin:'https://evil.example'})).status,403);
 assert.equal((await f.call('/api/images/'+row.id,'DELETE',undefined,{'x-library-token':''})).status,403);
});
test('invalid raster, incomplete upload and invalid thumbnail do not corrupt originals',async t=>{
 const f=await fixture(t);for(const b of [Buffer.from('<svg></svg>'),Buffer.from('<html>bad</html>'),Buffer.from([137,80,78,71])]){const {row,result}=await f.upload(b);assert.equal(result.status,415);assert.equal((await f.call('/api/images/'+row.id)).status,404);}
 const row=await(await f.call('/api/images','POST',{originalName:'partial.png',expectedSize:1000})).json();assert.equal((await f.call('/api/images/'+row.id+'/file','PUT',png)).status,400);
 assert.deepEqual(readdirSync(join(f.dir,'images','temp')),[]);
 const {row:ok}=await f.upload();assert.equal((await f.call('/api/images/'+ok.id+'/thumbnail','PUT',Buffer.from('<svg></svg>'))).status,415);assert.equal((await f.call('/image-media/'+ok.id)).status,200);
 assert.equal((await f.call('/api/images/'+ok.id+'/thumbnail','PUT',Buffer.alloc(8*1024*1024+1))).status,413);
 const v=await(await f.call('/api/videos','POST',{originalName:'v.mp4',expectedSize:png.length})).json();assert.equal((await f.call('/api/images/'+v.id+'/file','PUT',png)).status,404);
});
test('genuine supported raster formats use server MIME and preserve exact original bytes',async t=>{
 const f=await fixture(t);for(const [ext,mime]of [['jpg','image/jpeg'],['png','image/png'],['webp','image/webp'],['gif','image/gif'],['avif','image/avif']]){
 const buffer=readFileSync(new URL(`./fixtures/synthetic.${ext}`,import.meta.url)),{row,result}=await f.upload(buffer,'pretend.txt');assert.equal(result.status,200);assert.equal((await result.json()).mime,mime);const res=await f.call('/image-media/'+row.id);assert.deepEqual(Buffer.from(await res.arrayBuffer()),buffer);}
});
test('local instances use port-specific cookies without replacing the other instance session',async t=>{
 const a=await fixture(t),b=await fixture(t);assert.notEqual(a.cookie.split('=')[0],b.cookie.split('=')[0]);assert.equal((await a.call('/api/images','GET',undefined,{cookie:a.cookie+'; '+b.cookie})).status,200);assert.equal((await b.call('/api/images','GET',undefined,{cookie:a.cookie+'; '+b.cookie})).status,200);
});
test('image upload lock rejects parallel writes and deletion; cancellation clears its own temporary file',async t=>{
 const f=await fixture(t),row=await(await f.call('/api/images','POST',{originalName:'slow.png',expectedSize:png.length})).json();
 const req=request(f.app.origin+'/api/images/'+row.id+'/file',{method:'PUT',headers:{cookie:f.cookie,origin:f.app.origin,'x-library-token':f.token,'content-length':png.length}});req.on('error',()=>{});
 const closed=new Promise(r=>req.on('close',r));
 req.write(png.subarray(0,1));await new Promise(r=>setTimeout(r,80));
 assert.equal((await f.call('/api/images/'+row.id+'/file','PUT',png)).status,409);
 assert.equal((await f.call('/api/images/'+row.id,'DELETE')).status,409);
 req.destroy();await closed;await new Promise(r=>setTimeout(r,120));
 // 连接中断后保留已收前缀以便续传（最多一个临时文件），但记录仍在，不能变成幽灵记录
 assert.ok(readdirSync(join(f.dir,'images','temp')).length<=1,'最多保留一个续传用的临时文件');
 assert.equal((await f.call('/api/images/'+row.id)).status,200,'中断后记录应保留，供客户端续传');
 // 明确放弃这次上传后，临时文件与记录都必须清理干净
 await f.call('/api/images/'+row.id,'DELETE');
 await new Promise(r=>setTimeout(r,80));
 assert.equal((await f.call('/api/images/'+row.id)).status,404);
 assert.deepEqual(readdirSync(join(f.dir,'images','temp')),[]);
});
test('image disk-write failure returns a storage message and removes only its upload record',async t=>{
 const f=await fixture(t,{createUploadStream(){return new Writable({write(c,e,callback){callback(Object.assign(new Error('full'),{code:'ENOSPC'}));}});}}),{row,result}=await f.upload();assert.equal(result.status,507);assert.match((await result.json()).error,/空间/);assert.equal((await f.call('/api/images/'+row.id)).status,404);assert.deepEqual(readdirSync(join(f.dir,'images','temp')),[]);
});
test('identical image content is skipped as duplicate and different bytes stay separate',async t=>{
 const f=await fixture(t),first=await f.upload(png,'原图.png');assert.equal(first.result.status,200);const saved=await first.result.json();
 await f.call('/api/images/'+first.row.id,'PATCH',{title:'保留原图'});
 const dup=await f.upload(png,'改名副本.jpg');assert.equal(dup.result.status,200);const skipped=await dup.result.json();
 assert.equal(skipped.duplicate,true);assert.equal(skipped.existing.id,first.row.id);assert.equal(skipped.existing.title,'保留原图');
 assert.equal((await(await f.call('/api/images')).json()).total,1);
 assert.deepEqual(readdirSync(join(f.dir,'images','originals')),[first.row.id]);assert.deepEqual(readdirSync(join(f.dir,'images','temp')),[]);
 const other=await f.upload(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==','base64'),'另一张.png');
 assert.equal(other.result.status,200);assert.equal((await other.result.json()).duplicate,undefined);
 assert.equal((await(await f.call('/api/images')).json()).total,2);
 assert.equal(saved.mime,'image/png');
});

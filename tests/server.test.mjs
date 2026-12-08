import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync, writeFileSync, utimesSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { Writable } from 'node:stream';
import { createApp } from '../src/server.mjs';

async function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'video-http-'));
  let app, cookie, token;
  async function start() {
    app = createApp({ dataDir: dir, port: 0, ...options });
    await app.start();
    const home = await fetch(app.origin);
    cookie = home.headers.get('set-cookie').split(';')[0];
    token = (await (await fetch(`${app.origin}/api/session`, { headers: { cookie } })).json()).token;
  }
  await start();
  t.after(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }); });
  return {
    dir, get app() { return app; }, get cookie() { return cookie; }, get token() { return token; },
    async restart() { await app.close(); await start(); },
    async call(path, method = 'GET', body, extra = {}) {
      const headers = { cookie, ...(method === 'GET' ? {} : { origin: app.origin, 'x-library-token': token }), ...extra };
      if (body && typeof body === 'object' && !(body instanceof Uint8Array)) { body = JSON.stringify(body); headers['content-type'] = 'application/json'; }
      return fetch(`${app.origin}${path}`, { method, body, headers });
    },
    async upload(name = 'test.webm', body = Buffer.from('0123456789')) {
      const res = await this.call('/api/videos', 'POST', { originalName: name, expectedSize: body.length });
      assert.equal(res.status, 201);
      const v = await res.json();
      const upload = await this.call(`/api/videos/${v.id}/file`, 'PUT', body);
      assert.equal(upload.status, 200);
      return upload.json();
    }
  };
}

test('classification APIs enforce identity, preview without moving, apply once and undo',async t=>{
  const f=await fixture(t),group=await(await f.call('/api/groups','POST',{name:'合成旅行'})).json();
  const v=await f.upload('旅行_sample.webm');
  const config={rules:[{field:'filename',keywords:['旅行'],groupId:group.id,enabled:true}],applyToNewUploads:false};
  assert.equal((await f.call('/api/classification','PUT',config)).status,200);
  assert.equal((await fetch(f.app.origin+'/api/classification')).status,401);
  assert.equal((await f.call('/api/classification/preview','POST',{}, {origin:'https://foreign.example'})).status,403);
  const preview=await(await f.call('/api/classification/preview','POST',{scope:'ungrouped'})).json();assert.equal(preview.changed,1);
  assert.equal((await(await f.call('/api/videos/'+v.id)).json()).groupId,null);
  const response=await f.call('/api/classification/apply','POST',{token:preview.token});assert.equal(response.status,200);const batch=await response.json();
  assert.equal((await f.call('/api/classification/apply','POST',{token:preview.token})).status,409);
  assert.equal((await(await f.call('/api/videos/'+v.id)).json()).groupId,group.id);
  const undone=await(await f.call('/api/classification/undo','POST',{batchId:batch.batchId})).json();assert.equal(undone.restored,1);
  assert.equal((await(await f.call('/api/videos/'+v.id)).json()).groupId,null);
});

test('new upload auto-classification is opt-in and serves the dedicated module',async t=>{
  const f=await fixture(t),g=await(await f.call('/api/groups','POST',{name:'合成自动'})).json();
  assert.equal((await f.call('/classification.js')).status,200);
  await f.call('/api/classification','PUT',{rules:[{field:'filename',keywords:['AUTO'],groupId:g.id,enabled:true}],applyToNewUploads:true});
  const v=await f.upload('auto_example.webm');assert.equal(v.groupId,g.id);
  assert.equal((await f.call('/api/classification','PUT',{rules:[],applyToNewUploads:'yes'})).status,400);
});

// app.js 通过 import 依赖这个模块；未登记时会落到会话校验返回 401，整个视频页随即空白。
test('pagination module is served as JavaScript so the video page can load',async t=>{
  const f=await fixture(t);
  const res=await f.call('/pagination.js');
  assert.equal(res.status,200);
  assert.match(res.headers.get('content-type')||'',/text\/javascript/);
  const source=await res.text();
  assert.match(source,/export function buildPageList/);
  assert.match(source,/export function createPaginationRenderer/);
});

test('binary uploads support normal, open-ended and suffix Range reads', async t => {
  const f = await fixture(t);
  const v = await f.upload();
  for (const [range, want] of [['bytes=2-5','2345'],['bytes=7-','789'],['bytes=-3','789']]) {
    const res = await f.call(`/media/${v.id}`, 'GET', undefined, { range });
    assert.equal(res.status, 206); assert.equal(await res.text(), want);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  }
  const invalid = await f.call(`/media/${v.id}`, 'GET', undefined, { range: 'bytes=15-20' });
  assert.equal(invalid.status, 416); assert.equal(invalid.headers.get('content-range'), 'bytes */10');
  assert.equal((await f.call(`/media/${v.id}`, 'GET', undefined, { range:'bytes=0-1,4-5' })).status, 416);
});

test('Host, cross-site reads, foreign Origin and absent write token are rejected', async t => {
  const f = await fixture(t);
  const hostStatus=await new Promise((resolve,reject)=>{
    const req=request(`${f.app.origin}/api/videos`,{headers:{host:'evil.example',cookie:f.cookie}},res=>{res.resume();resolve(res.statusCode);});
    req.on('error',reject); req.end();
  });
  assert.equal(hostStatus, 403);
  assert.equal((await f.call('/api/videos', 'GET', undefined, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await f.call('/api/groups', 'POST', { name:'bad' }, { origin:'https://evil.example' })).status, 403);
  assert.equal((await f.call('/api/groups', 'POST', { name:'bad' }, { 'x-library-token':'' })).status, 403);
  assert.equal((await fetch(`${f.app.origin}/api/videos`)).status, 401);
  assert.equal((await f.call('/api/groups', 'POST', 'name=x', { 'content-type':'application/x-www-form-urlencoded' })).status, 415);
});

test('completed files cannot be overwritten and invalid ids cannot read paths', async t => {
  const f = await fixture(t);
  const v = await f.upload();
  assert.equal((await f.call(`/api/videos/${v.id}/file`, 'PUT', Buffer.from('hacked'))).status, 409);
  assert.equal(await (await f.call(`/media/${v.id}`)).text(), '0123456789');
  assert.equal((await f.call('/media/not-a-uuid')).status, 400);
  assert.equal((await f.call('/src/store.mjs')).status, 404);
});

test('unknown files download as attachments and HTML/SVG cannot become executable covers', async t => {
  const f = await fixture(t);
  const v = await f.upload('demo.html', Buffer.from('<script>alert(1)</script>'));
  const res = await f.call(`/media/${v.id}`);
  assert.equal(res.headers.get('content-type'), 'application/octet-stream');
  assert.match(res.headers.get('content-disposition'), /^attachment/);
  assert.equal((await f.call(`/api/videos/${v.id}/cover`, 'PUT', Buffer.from('<svg></svg>'), { 'content-type':'image/png' })).status, 415);
  const fakeVideo = await f.upload('fake.mp4', Buffer.from('<html>bad</html>'));
  const media = await f.call(`/media/${fakeVideo.id}`);
  assert.equal(media.headers.get('content-type'), 'video/mp4');
  assert.equal(media.headers.get('x-content-type-options'), 'nosniff');
});

test('editing, groups, moving, favorites and deleting preserve library semantics', async t => {
  const f = await fixture(t);
  const v = await f.upload();
  const group = await (await f.call('/api/groups','POST',{ name:'摄影' })).json();
  assert.equal((await f.call(`/api/videos/${v.id}`, 'PATCH', { title:'海边 100%', tags:['中国'], favorite:true, duration:12, progress:4 })).status, 200);
  assert.equal((await f.call('/api/videos/move','POST',{ ids:[v.id],groupId:group.id })).status, 200);
  assert.equal((await (await f.call('/api/videos?q=%E4%B8%AD%E5%9B%BD&view=favorites')).json()).total, 1);
  assert.equal((await f.call(`/api/groups/${group.id}`, 'DELETE')).status, 200);
  assert.equal((await (await f.call(`/api/videos/${v.id}`)).json()).groupId, null);
  assert.equal((await f.call(`/api/videos/${v.id}`, 'DELETE')).status, 200);
  assert.equal((await (await f.call('/api/videos')).json()).total, 0);
});

test('incomplete upload is discarded and its temporary file is removed', async t => {
  const f = await fixture(t);
  const v = await (await f.call('/api/videos','POST',{ originalName:'cut.mp4',expectedSize:10 })).json();
  assert.equal((await f.call(`/api/videos/${v.id}/file`, 'PUT', Buffer.from('cut'))).status, 400);
  assert.deepEqual(readdirSync(join(f.dir,'temp')), []);
  assert.equal((await f.call(`/api/videos/${v.id}`)).status, 404);
});

test('concurrent writes to the same upload id are rejected', async t => {
  const f = await fixture(t);
  const v = await (await f.call('/api/videos','POST',{ originalName:'slow.mp4',expectedSize:4 })).json();
  const req = request(`${f.app.origin}/api/videos/${v.id}/file`, { method:'PUT',headers:{cookie:f.cookie,origin:f.app.origin,'x-library-token':f.token,'content-length':4} });
  req.on('error',()=>{});
  const finished = new Promise(resolve => req.on('close', resolve));
  req.write('t');
  await new Promise(resolve => setTimeout(resolve, 80));
  // 第二个请求必须被拒绝，不能覆盖正在进行的那一个
  assert.equal((await f.call(`/api/videos/${v.id}/file`,'PUT',Buffer.from('test'))).status,409);

  // 中断第一个请求：此时已写入的前缀会被保留，供客户端断点续传
  req.destroy();
  await finished;
  await new Promise(resolve => setTimeout(resolve, 120));
  const partials = readdirSync(join(f.dir,'temp'));
  assert.ok(partials.length <= 1, `最多保留一个续传用的临时文件，实际：${JSON.stringify(partials)}`);

  // 放弃这次上传后，临时文件必须被清掉，不能长期占空间
  await f.call(`/api/videos/${v.id}`,'DELETE');
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.deepEqual(readdirSync(join(f.dir,'temp')),[]);
});

test('disk write failure produces a storage message and cleans the upload record', async t => {
  const f = await fixture(t, { createUploadStream() { return new Writable({ write(chunk, encoding, callback) { const e=new Error('disk full'); e.code='ENOSPC'; callback(e); } }); } });
  const v = await (await f.call('/api/videos','POST',{ originalName:'full.mp4',expectedSize:4 })).json();
  const res = await f.call(`/api/videos/${v.id}/file`,'PUT',Buffer.from('test'));
  assert.equal(res.status,507);
  assert.match((await res.json()).error,/空间/);
  assert.equal((await f.call(`/api/videos/${v.id}`)).status,404);
});

test('restart invalidates previous session and retains video progress', async t => {
  const f = await fixture(t);
  const v = await f.upload();
  await f.call(`/api/videos/${v.id}`,'PATCH',{ progress:3 });
  const cookie=f.cookie, token=f.token;
  await f.restart();
  assert.equal((await f.call('/api/videos','GET',undefined,{cookie})).status,401);
  assert.equal((await f.call('/api/groups','POST',{name:'x'},{'x-library-token':token})).status,403);
  assert.equal((await (await f.call(`/api/videos/${v.id}`)).json()).progress,3);
});

test('zero byte files are saved without pretending that they are playable', async t => {
  const f=await fixture(t);
  const v=await f.upload('empty.webm',Buffer.alloc(0));
  const res=await f.call(`/media/${v.id}`,'GET',undefined,{range:'bytes=0-'});
  assert.equal(res.status,416);
  assert.equal(v.size,0);
});

test('renamed identical content is skipped without changing the original or retaining another file',async t=>{
  const f=await fixture(t),first=await f.upload('original.webm');
  await f.call(`/api/videos/${first.id}`,'PATCH',{favorite:true,title:'保留原视频',tags:['原标签']});
  const duplicate=await f.upload('renamed.mp4');
  assert.equal(duplicate.duplicate,true);
  assert.equal(duplicate.existing.id,first.id);
  assert.equal(duplicate.existing.title,'保留原视频');
  const library=await(await f.call('/api/videos')).json();
  assert.equal(library.total,1);assert.equal(library.items[0].favorite,true);
  assert.deepEqual(library.items[0].tags,['原标签']);
  assert.deepEqual(readdirSync(join(f.dir,'videos')),[first.id]);
  assert.deepEqual(readdirSync(join(f.dir,'temp')),[]);
  await f.restart();
  assert.equal((await f.upload('again.webm')).duplicate,true);
});

test('same names and sizes with different bytes remain separate videos',async t=>{
  const f=await fixture(t);
  const first=await f.upload('same.webm',Buffer.from('0123456789'));
  const second=await f.upload('same.webm',Buffer.from('9876543210'));
  assert.notEqual(first.id,second.id);assert.equal(second.duplicate,undefined);
  assert.equal((await(await f.call('/api/videos')).json()).total,2);
});

test('concurrent identical uploads save exactly one copy and classify only the saved original',async t=>{
  const f=await fixture(t),g=await(await f.call('/api/groups','POST',{name:'自动组'})).json();
  await f.call('/api/classification','PUT',{rules:[{field:'filename',keywords:['match'],groupId:g.id,enabled:true}],applyToNewUploads:true});
  const results=await Promise.all([f.upload('match-a.webm'),f.upload('match-b.webm')]);
  assert.equal(results.filter(r=>r.duplicate).length,1);
  const original=results.find(r=>!r.duplicate);
  assert.equal(results.find(r=>r.duplicate).existing.id,original.id);
  assert.equal(original.groupId,g.id);
  assert.equal((await(await f.call('/api/videos')).json()).total,1);
  assert.equal(readdirSync(join(f.dir,'videos')).length,1);
  assert.deepEqual(readdirSync(join(f.dir,'temp')),[]);
});

test('legacy ready video without a fingerprint participates in duplicate detection',async t=>{
  const f=await fixture(t),first=await f.upload('legacy.webm');
  const db=new DatabaseSync(join(f.dir,'library.sqlite'));
  db.prepare('UPDATE videos SET contentHash=NULL,hashMtime=NULL WHERE id=?').run(first.id);db.close();
  await f.restart();
  const duplicate=await f.upload('legacy-renamed.webm');
  assert.equal(duplicate.duplicate,true);assert.equal(duplicate.existing.id,first.id);
});

test('deleted or missing originals do not prevent restoring the same content',async t=>{
  const f=await fixture(t),first=await f.upload('first.webm');
  await f.call(`/api/videos/${first.id}`,'DELETE');
  const restored=await f.upload('restored.webm');assert.equal(restored.duplicate,undefined);
  rmSync(join(f.dir,'videos',restored.id));
  const another=await f.upload('missing-restored.webm');assert.equal(another.duplicate,undefined);
  assert.equal(await(await f.call(`/media/${another.id}`)).text(),'0123456789');
});

test('externally changed originals are rehashed rather than incorrectly skipped from a stale cache',async t=>{
  const f=await fixture(t),first=await f.upload('mutable.webm');
  const path=join(f.dir,'videos',first.id);
  writeFileSync(path,'9876543210');const changed=new Date(Date.now()+5000);utimesSync(path,changed,changed);
  const fresh=await f.upload('old-content.webm');assert.equal(fresh.duplicate,undefined);
  const duplicate=await f.upload('changed-content.webm',Buffer.from('9876543210'));
  assert.equal(duplicate.duplicate,true);assert.equal(duplicate.existing.id,first.id);
});

test('non-ASCII session and token inputs are rejected without internal server errors', async t => {
  const f=await fixture(t);
  assert.equal((await f.call('/api/videos','GET',undefined,{cookie:'library_session='+'é'.repeat(64)})).status,401);
  assert.equal((await f.call('/api/groups','POST',{name:'x'},{'x-library-token':'é'.repeat(64)})).status,403);
});

test('batch delete removes selected videos and validates the id list',async t=>{
 const f=await fixture(t);
 const a=await f.upload('a.webm'),b=await f.upload('b.webm',Buffer.from('bbbbbbbbbb')),c=await f.upload('c.webm',Buffer.from('cccccccccc'));
 assert.equal((await f.call('/api/videos/delete','POST',{ids:[]})).status,400);
 assert.equal((await f.call('/api/videos/delete','POST',{ids:['not-a-uuid']})).status,400);
 assert.equal((await f.call('/api/videos/delete','POST',{ids:[a.id,'00000000-0000-4000-8000-000000000000']})).status,404);
 assert.equal((await(await f.call('/api/videos')).json()).total,3);
 assert.equal((await f.call('/api/videos/delete','POST',{ids:[a.id,b.id,b.id]})).status,200);
 assert.equal((await f.call('/api/videos/'+a.id)).status,404);
 const list=await(await f.call('/api/videos')).json();assert.equal(list.total,1);assert.equal(list.items[0].id,c.id);
 assert.deepEqual(readdirSync(join(f.dir,'videos')),[c.id]);
 assert.equal((await f.call('/api/videos/delete','POST',{ids:[c.id]})).status,200);
 assert.equal((await(await f.call('/api/videos')).json()).total,0);
});

import { mkdirSync } from 'node:fs';

// 编辑视频时点选的候选标签来自 /api/library；自己写的标签保存后也要在这里出现。
test('library payload carries the selectable tag list and new tags join it',async t=>{
  const f=await fixture(t);
  assert.deepEqual((await(await f.call('/api/library')).json()).tags,[],'空库没有候选标签');

  const first=await f.upload('第一个.webm');
  const saved=await(await f.call(`/api/videos/${first.id}`,'PATCH',{tags:['自制标签','旅行']})).json();
  assert.deepEqual(saved.tags,['自制标签','旅行'],'自己写的标签被保存');

  const after=await(await f.call('/api/library')).json();
  assert.deepEqual(after.tags.map(e=>e.tag).sort(),['旅行','自制标签'].sort(),'新标签进入可选清单');
  assert.equal(after.tags.every(e=>e.count===1),true);

  const second=await f.upload('第二个.webm',Buffer.from('second-video'));
  await f.call(`/api/videos/${second.id}`,'PATCH',{tags:['旅行']});
  const shared=await(await f.call('/api/library')).json();
  assert.equal(shared.tags.find(e=>e.tag==='旅行').count,2,'同一标签跨视频计数');
  assert.equal(shared.stats.total,2);
});

// 标签编辑界面依赖这些元素与模块；服务端漏登记模块或页面漏掉元素都会让编辑功能失效。
test('served page ships the tag editor markup and its module',async t=>{
  const f=await fixture(t);
  const html=await(await f.call('/')).text();
  for(const id of ['tag-suggestions','edit-tags','edit-tag-add','edit-tag-chips','edit-tag-suggestions','edit-tag-hint']){
    assert.match(html,new RegExp(`id="${id}"`),`页面应包含 #${id}`);
  }
  const module=await f.call('/tags.js');
  assert.equal(module.status,200);
  assert.match(module.headers.get('content-type')||'',/text\/javascript/);
  const source=await module.text();
  for(const name of ['parseTagInput','mergeTags','suggestedTags','tagLabel','fillTagSuggestions']){
    assert.match(source,new RegExp(`export function ${name}`),`模块应导出 ${name}`);
  }
});

// 批次删除的失败项要能按标题回报并保留重试入口。
test('batch delete reports failed items by title and keeps them retryable',async t=>{
 const f=await fixture(t);
 const locked=await f.upload('被占用.webm'),ok=await f.upload('正常.webm',Buffer.from('abcdefghij'));
 rmSync(join(f.dir,'videos',locked.id));mkdirSync(join(f.dir,'videos',locked.id));
 const result=await(await f.call('/api/videos/delete','POST',{ids:[locked.id,ok.id]})).json();
 assert.equal(result.deleted,1);assert.equal(result.failed.length,1);assert.equal(result.failed[0].id,locked.id);assert.equal(result.failed[0].title,'被占用');
 const item=(await(await f.call('/api/videos')).json()).items.find(v=>v.id===locked.id);
 assert.equal(item.state,'deleting');
 rmSync(join(f.dir,'videos',locked.id),{recursive:true});
 const retry=await(await f.call('/api/videos/delete','POST',{ids:[locked.id]})).json();
 assert.equal(retry.deleted,1);assert.equal(retry.failed.length,0);
 assert.equal((await(await f.call('/api/videos')).json()).total,0);
});


test('video dimension PATCH persists through HTTP restart and rejects malformed pairs',async t=>{
 const f=await fixture(t),v=await f.upload();
 let response=await f.call(`/api/videos/${v.id}`,'PATCH',{width:1080,height:1920});assert.equal(response.status,200);assert.equal((await response.json()).width,1080);
 await f.restart();const list=await(await f.call('/api/videos')).json();assert.equal(list.items[0].height,1920);
 response=await f.call(`/api/videos/${v.id}`,'PATCH',{title:'不应修改',width:0,height:1});assert.equal(response.status,400);
 const actual=await(await f.call(`/api/videos/${v.id}`)).json();assert.equal(actual.title,v.title);assert.equal(actual.height,1920);
});

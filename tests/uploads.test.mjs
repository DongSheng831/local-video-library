import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {webcrypto} from 'node:crypto';

function fixture({previewResult}={}) {
  const elements=new Map(),requests=[],created=[],calls=[];
  const el=id=>{
    if(!elements.has(id))elements.set(id,{value:'',textContent:'',innerHTML:'',hidden:false,open:false,style:{},classList:{add(){},remove(){}},querySelector(selector){return el(id+selector);},showModal(){this.open=true;},click(){this.onclick?.();}});
    return elements.get(id);
  };
  class XHR {
    upload={}; status=0; responseText='';
    open(method,path){this.path=path;}
    setRequestHeader(){}
    send(file){this.file=file;requests.push(this);}
    progress(loaded){this.upload.onprogress({lengthComputable:true,loaded,total:this.file.size});}
    finish(status=200,value={}){this.status=status;this.responseText=JSON.stringify(status===200?value:{error:'写入失败'});this.onload();}
    abort(){this.onabort();}
  }
  const document={getElementById:el,addEventListener(){},createElement(){
    const listeners={};return {muted:false,playsInline:false,preload:'',duration:0,videoWidth:0,readyState:2,
      addEventListener(name,fn){listeners[name]=fn;},removeEventListener(name){delete listeners[name];},
      set src(value){queueMicrotask(()=>listeners.loadedmetadata?.());},removeAttribute(){},load(){}};
  }};
  const source=readFileSync(new URL('../public/upload.js',import.meta.url),'utf8').replace(/^import .*;\s*$/gm,'').replace(/export (async )?function /g,(_,asyncPrefix)=>`${asyncPrefix||''}function `);
  const sandbox={document,window:{addEventListener(){}},XMLHttpRequest:XHR,crypto:webcrypto,URL:{createObjectURL(){return 'blob:fixture';},revokeObjectURL(){}},setTimeout,clearTimeout,queueMicrotask,
    bytes:n=>`${n} B`,escapeHtml:String,icon:()=>'',toast(){},authHeaders:()=>({}),api:async(path,method,body)=>{
      calls.push({path,method,body});
      if(method==='POST'){created.push(body);return {id:String(created.length)};}return {};
    }};
  sandbox.previewResult=previewResult;
  runInNewContext(source+'\nif(globalThis.previewResult)extractPreview=async()=>globalThis.previewResult;this.factory=setupUploads;',sandbox);
  const uploads=sandbox.factory({currentGroup:()=>'',refresh:async()=>{}});
  const tick=()=>new Promise(resolve=>setImmediate(resolve));
  return {uploads,el,requests,created,calls,tick};
}

test('a decoded video without a usable cover still saves metadata and completes upload',async()=>{
 const f=fixture({previewResult:{duration:6,width:320,height:180,cover:null,warning:'抽样画面较暗，可手动选帧'}});f.uploads.addFiles([{name:'synthetic-black.mp4',size:100}]);await f.tick();f.requests[0].finish();await f.tick();await f.tick();const patch=f.calls.find(call=>call.method==='PATCH');assert.equal(patch?.body.duration,6);assert.equal(patch?.body.width,320);assert.equal(patch?.body.height,180);assert.equal(f.calls.some(call=>call.path.endsWith('/cover')),false,'不得上传null或黑封面');assert.match(f.el('upload-summary').textContent,/已保存 1/);assert.match(f.el('upload-list').innerHTML,/可手动选帧/);
});

test('batch selection uses bounded concurrency and reports weighted total transfer progress',async()=>{
  const f=fixture();f.el('upload-group').value='travel';
  f.uploads.addFiles([{name:'one.webm',size:100},{name:'two.webm',size:300},{name:'three.webm',size:600}]);
  await f.tick();assert.equal(f.requests.length,2);
  assert.ok(f.created.every(body=>body.groupId==='travel'));
  f.requests[0].progress(50);f.requests[1].progress(150);
  assert.equal(f.el('upload-total-progress').value,20);
  f.requests[0].finish();await f.tick();await f.tick();
  assert.equal(f.requests.length,3);
  f.requests[1].finish();f.requests[2].finish();await f.tick();await f.tick();
  assert.equal(f.el('upload-total-progress').value,100);
  assert.match(f.el('upload-summary').textContent,/已保存 3/);
  assert.equal(f.el('retry-failed').hidden,true);
});

test('retry failed batch items does not resubmit already saved videos',async()=>{
  const f=fixture();f.uploads.addFiles([{name:'saved.webm',size:100},{name:'retry.webm',size:100}]);await f.tick();
  f.requests[0].finish();f.requests[1].finish(500);await f.tick();await f.tick();
  assert.match(f.el('upload-summary').textContent,/失败 1/);
  assert.equal(f.el('retry-failed').hidden,false);
  f.el('retry-failed').click();await f.tick();
  assert.equal(f.created.length,3);
  assert.equal(f.created.filter(body=>body.originalName==='saved.webm').length,1);
  assert.equal(f.requests[2].file.name,'retry.webm');
  f.requests[2].finish();await f.tick();await f.tick();
  assert.match(f.el('upload-summary').textContent,/已保存 2/);
  assert.equal(f.el('retry-failed').hidden,true);
});

test('duplicates are shown as skipped, never generate previews and are excluded from retry',async()=>{
  const f=fixture();f.uploads.addFiles([{name:'duplicate.webm',size:100},{name:'new.webm',size:100}]);await f.tick();
  f.requests[0].finish(200,{duplicate:true,existing:{id:'original',title:'已有视频'}});
  f.requests[1].finish(500);await f.tick();await f.tick();
  assert.match(f.el('upload-summary').textContent,/重复跳过 1/);
  assert.match(f.el('upload-summary').textContent,/已保存 0/);
  assert.match(f.el('upload-list').innerHTML,/重复，已跳过/);
  assert.match(f.el('upload-list').innerHTML,/已有视频/);
  assert.ok(!f.calls.some(c=>c.path.includes('/1/')||c.path.endsWith('/1')));
  f.el('retry-failed').click();await f.tick();
  assert.equal(f.created.filter(c=>c.originalName==='duplicate.webm').length,1);
  f.requests[2].finish();await f.tick();await f.tick();
  assert.match(f.el('upload-summary').textContent,/已保存 1.*重复跳过 1/);
  assert.equal(f.el('retry-failed').hidden,true);
});

test('completed transfer is labelled as duplicate checking until the server finishes',async()=>{
  const f=fixture();f.uploads.addFiles([{name:'large.webm',size:100}]);await f.tick();
  f.requests[0].progress(100);
  assert.match(f.el('upload-list').innerHTML,/检查重复/);
  assert.match(f.el('upload-summary').textContent,/处理中 1/);
  assert.doesNotMatch(f.el('upload-list').innerHTML,/data-cancel=/);
  f.requests[0].finish(200,{duplicate:true,existing:{id:'original',title:'已有'}});await f.tick();await f.tick();
  assert.doesNotMatch(f.el('upload-summary').textContent,/处理中/);
});

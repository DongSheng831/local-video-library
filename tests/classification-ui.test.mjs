import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

function fixture({legacy=false,delayPreview=false}={}){
  const elements=new Map(),calls=[];let finishPreview;
  const el=id=>{if(!elements.has(id))elements.set(id,{value:'ungrouped',checked:false,disabled:false,open:false,textContent:'',innerHTML:'',classList:{toggle(){}},listeners:{},replaceChildren(){this.innerHTML='';},showModal(){this.open=true;},close(){this.open=false;this.listeners.close?.();},addEventListener(name,fn){this.listeners[name]=fn;},querySelectorAll(){return [];}});return elements.get(id);};
  const config={rules:[{id:'rule',field:'filename',keywords:['旅行'],groupId:'group',enabled:true}],applyToNewUploads:false,lastBatch:null};
  const source=readFileSync(new URL('../public/classification.js',import.meta.url),'utf8').replace(/^import .*;\s*$/gm,'').replace(/export function /g,'function ');
  const sandbox={document:{getElementById:el},escapeHtml:String,toast(){},api:async(path,method,body)=>{
    calls.push({path,method,body});if(legacy)throw Object.assign(new Error('not found'),{status:404});
    if(path.endsWith('/preview')&&delayPreview)return new Promise(resolve=>{finishPreview=()=>resolve({token:'late-token',changed:1,scanned:1,eligible:1,conflicts:0,unmatched:0,unchanged:0,excludedGrouped:0,groups:[],samples:[],conflictSamples:[]});});
    return structuredClone(config);
  }};
  runInNewContext(source+'\nthis.factory=setupClassification;',sandbox);
  const controller=sandbox.factory({getGroups:()=>[{id:'group',name:'合成组'}],refresh:async()=>{}});
  return {controller,el,calls,finish:()=>finishPreview()};
}

test('legacy backend explains restart and cannot be mistaken for empty settings',async()=>{
  const f=fixture({legacy:true});await f.controller.open();
  assert.match(f.el('classify-message').textContent,/停止.*重新启动/);assert.equal(f.el('classify-save').disabled,true);assert.equal(f.el('classify-preview').disabled,true);
});

test('late preview after scope change cannot enable stale classification execution',async()=>{
  const f=fixture({delayPreview:true});await f.controller.open();const pending=f.el('classify-preview').onclick();
  f.el('classify-scope').value='all';f.el('classify-scope').onchange();f.finish();await pending;
  assert.equal(f.el('classify-apply').disabled,true);await f.el('classify-apply').onclick();
  assert.equal(f.calls.filter(c=>c.path.endsWith('/apply')).length,0);
});

test('creating a group and returning preserves unsaved rule keywords and upload opt-in',async()=>{
  const f=fixture();await f.controller.open();
  f.el('classify-rules').oninput({target:{dataset:{field:'keywords'},value:'待保存关键词',closest:()=>({dataset:{rule:'0'}})}});
  f.el('classify-new').checked=true;f.el('classify-new').onchange();f.el('classify-create-group').onclick();await f.controller.open();
  assert.match(f.el('classify-rules').innerHTML,/待保存关键词/);assert.equal(f.el('classify-new').checked,true);
  assert.equal(f.el('classify-preview').disabled,false);assert.equal(f.el('classify-apply').disabled,true);assert.match(f.el('classify-dirty').textContent,/有修改/);
});

test('clicking preview with dirty rules auto-saves via PUT before POST preview',async()=>{
  const f=fixture();await f.controller.open();
  f.el('classify-rules').oninput({target:{dataset:{field:'keywords'},value:'自动保存词',closest:()=>({dataset:{rule:'0'}})}});
  assert.equal(f.el('classify-preview').disabled,false);
  assert.equal(f.el('classify-apply').disabled,true);
  await f.el('classify-preview').onclick();
  const putIdx=f.calls.findIndex(c=>c.method==='PUT'&&c.path==='/api/classification');
  const previewIdx=f.calls.findIndex(c=>c.method==='POST'&&c.path==='/api/classification/preview');
  assert.ok(putIdx>=0&&previewIdx>putIdx,'应先 PUT 保存再 POST 预览');
  assert.deepEqual([...f.calls[putIdx].body.rules[0].keywords],['自动保存词']);
  assert.match(f.el('classify-message').textContent,/已自动保存规则/);
  assert.equal(f.el('classify-dirty').textContent,'规则已保存。');
});

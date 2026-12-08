import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,renameSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runInNewContext} from 'node:vm';
import {openStore} from '../src/store.mjs';
import {parseTagInput,mergeTags,suggestedTags,tagLabel,fillTagSuggestions,MAX_TAG_LENGTH} from '../public/tags.js';
import {createPaginationRenderer} from '../public/pagination.js';

function fakeElement(ownerDocument){
  const children=[],queries=new Map();
  return {
    children, ownerDocument, value:'', textContent:'', innerHTML:'', className:'', hidden:false, disabled:false, checked:false,
    style:{}, dataset:{}, files:[], open:false,
    classList:{toggle(){},add(){},remove(){},contains(){return false;}},
    append(...nodes){children.push(...nodes);}, remove(){}, focus(){ownerDocument.activeElement=this;}, select(){}, click(){}, showModal(){this.open=true;}, close(){this.open=false;},
    querySelector(selector){if(!queries.has(selector))queries.set(selector,fakeElement(ownerDocument));return queries.get(selector);}, querySelectorAll(){return [];}, addEventListener(){}, setAttribute(){}, getBoundingClientRect(){return {left:0,top:0,right:0,bottom:0};}
  };
}
// 在假 DOM 里真正执行 app.js：任何未声明的标识符（例如漏掉的 MAX_TAGS）都会立刻抛错。
// 这类错误 node --check 查不出来，但会当场让整个视频页脚本停止执行。
function runAppInFakeDom({api:apiImpl,extractPreview:previewImpl,pickedCover=null,pickerBusy=false}={}){
  const elements=new Map();
  const document={
    getElementById(id){if(!elements.has(id))elements.set(id,fakeElement(document));return elements.get(id);},
    createElement(){return fakeElement(document);},
    querySelector(){return null;}, querySelectorAll(){return [];}, addEventListener(){}
  };
  const source=readFileSync(new URL('../public/app.js',import.meta.url),'utf8')
    .replace(/^import .*;\s*$/gm,'')
    .replace(/^start\(\)\.catch\(report\);\s*$/m,'');
  const sandbox={
    document, window:{addEventListener(){}}, URLSearchParams, AbortController,
    api:apiImpl||(async()=>new Promise(()=>{})), initSession:async()=>{},
    fillIcons(){}, icon:()=>'', escapeHtml:String, bytes:String, duration:String, toast(){},
    setupUploads(){}, extractPreview:previewImpl||(async()=>null), setupPlayer:()=>({open(){}}), attachPreviews(){}, stopPreview(){},
    setupCoverPicker:()=>({reset(){},get cover(){return pickedCover;},get busy(){return pickerBusy;}}),
    // 刷视频模块在假 DOM 里不需要真的建界面，只要存在且可调用即可
    setupReel:()=>({open(){},close(){}}),
    // 局域网判断：假 DOM 里当作本机访问（不显示退出按钮）
    isLanSession:()=>false,
    createPaginationRenderer, parseTagInput, mergeTags, suggestedTags, tagLabel, fillTagSuggestions, MAX_TAG_LENGTH
  };
  // 在源码末尾挂一个函数，把内部状态回传给测试（跨 context 的函数调用是共享的）
  runInNewContext(source+'\nglobalThis.__probe=()=>({state,edit,refresh});',sandbox);
  return {probe:sandbox.__probe(), document, elements, element:id=>elements.get(id)};
}

test('saving a selected video frame uploads it only on form submit',async()=>{
 const calls=[],frame={synthetic:'picked-frame'};
 const f=runAppInFakeDom({pickedCover:frame,api:async(path,method,body)=>{calls.push({path,method,body});if(path==='/api/videos/a'&&!method)return {title:'A',tags:[],groupId:null};if(path==='/api/library')return {stats:{total:0,favorites:0,ungrouped:0,bytes:0},groups:[],tags:[],warnings:[]};return {items:[],total:0,page:1,pages:1};}});
 await f.probe.edit('a');assert.equal(calls.filter(c=>c.method==='PUT').length,0);
 await f.element('edit-form').onsubmit({preventDefault(){},submitter:{disabled:false}});
 const put=calls.find(c=>c.method==='PUT');assert.equal(put?.path,'/api/videos/a/cover');assert.equal(put?.body,frame);
});
test('a saving frame stays bound to its original video when another edit opens',async()=>{
 let release;const calls=[],frame={synthetic:'picked-frame'};
 const f=runAppInFakeDom({pickedCover:frame,api:async(path,method,body)=>{calls.push({path,method,body});if(method==='PATCH')return new Promise(resolve=>release=resolve);if(path.startsWith('/api/videos/')&&!method)return {title:path,tags:[],groupId:null};return {};}});
 await f.probe.edit('a');const pending=f.element('edit-form').onsubmit({preventDefault(){},submitter:{disabled:false}});await f.probe.edit('b');release({});await pending;const put=calls.find(c=>c.method==='PUT');assert.equal(put?.path,'/api/videos/a/cover');assert.equal(f.probe.state.editing,'b');assert.equal(f.element('edit-dialog').open,true);
});
test('saving while a screenshot is pending does not write metadata or a cover',async()=>{
 const calls=[],f=runAppInFakeDom({pickerBusy:true,api:async(path,method)=>{calls.push({path,method});return {title:'A',tags:[],groupId:null};}});await f.probe.edit('a');await f.element('edit-form').onsubmit({preventDefault(){},submitter:{disabled:false}});assert.equal(calls.filter(c=>c.method).length,0);
});
test('cover write failure stays visible in the editor and retains the pending selection',async()=>{
 const frame={synthetic:'pending'},f=runAppInFakeDom({pickedCover:frame,api:async(path,method)=>{if(method==='PUT')throw Error('合成拒绝写入');return {title:'A',tags:[],groupId:null};}});await f.probe.edit('a');const submit={disabled:false};await f.element('edit-form').onsubmit({preventDefault(){},submitter:submit});assert.equal(f.element('edit-dialog').open,true);assert.equal(f.probe.state.editing,'a');assert.equal(submit.disabled,false);assert.match(f.element('cover-frame-status').textContent,/合成拒绝写入/);
});

function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'video-tags-'));
  const store=openStore(dir);
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  return {dir,store};
}
function video(store,meta={}){
  const v=store.beginVideo({originalName:'原片.webm',expectedSize:4,...meta});
  writeFileSync(store.tempPath(v.id),'test');
  renameSync(store.tempPath(v.id),store.videoPath(v.id));
  return store.completeUpload(v.id);
}

test('标签输入按中英文逗号、顿号等分隔并去空白',()=>{
  assert.deepEqual(parseTagInput('旅行，摄影'),['旅行','摄影']);
  assert.deepEqual(parseTagInput('旅行, 摄影 、 城市'),['旅行','摄影','城市']);
  assert.deepEqual(parseTagInput('   '),[]);
  assert.deepEqual(parseTagInput(undefined),[]);
  assert.deepEqual(parseTagInput('旅行\n摄影\t城市'),['旅行','摄影','城市']);
});

test('合并标签忽略大小写去重并保持先后顺序',()=>{
  assert.deepEqual(mergeTags(['旅行'],['摄影','旅行']),['旅行','摄影']);
  assert.deepEqual(mergeTags(['Travel'],['travel','TRAVEL']),['Travel']);
  assert.deepEqual(mergeTags(['旅行'],['','  ']),['旅行']);
  assert.deepEqual(mergeTags([],undefined),[]);
});

test('超长标签被截断到上限长度',()=>{
  const long='甲'.repeat(MAX_TAG_LENGTH+15);
  assert.equal(parseTagInput(long)[0].length,MAX_TAG_LENGTH);
  assert.equal(mergeTags([long])[0].length,MAX_TAG_LENGTH);
});

test('候选标签排除已选中的，并按使用次数排序',()=>{
  const library=[{tag:'旅行',count:1},{tag:'摄影',count:5},{tag:'城市',count:3}];
  assert.deepEqual(suggestedTags(library,['旅行']).map(e=>e.tag),['摄影','城市']);
  assert.deepEqual(suggestedTags(library,['旅行']).map(tagLabel),['摄影 (5)','城市 (3)']);
  assert.deepEqual(suggestedTags(library,['旅行','LVXING']).map(e=>e.tag),['摄影','城市'],
    '已选的旅行被排除，未匹配的写法不影响');
  assert.deepEqual(suggestedTags(library,[{tag:'旅行'},null]).map(e=>e.tag),['摄影','城市','旅行'],
    '非字符串的已选项被忽略，不会误排除');
  assert.deepEqual(suggestedTags(['Travel'],['travel']),[],'大小写不同也算已选');
  assert.deepEqual(suggestedTags(['Travel'],['TRAVEL']),[],'大小写不同也算已选');
  assert.deepEqual(suggestedTags(['Travel'],['旅行']).map(e=>e.tag),['Travel']);
  assert.deepEqual(suggestedTags([],[]),[]);
  assert.deepEqual(suggestedTags(['甲',{tag:'乙',count:2}],[]).map(e=>e.tag),['乙','甲'],'使用次数多的排前面');
});

// 核心诉求：自己写的标签要能记录，并在以后成为可选项。
test('自己写的标签被记录，并出现在以后的可选清单里',t=>{
  const f=fixture(t);
  const first=video(f.store,{title:'第一个'});
  assert.deepEqual(f.store.tags(),[],'刚开始没有可选标签');

  f.store.updateVideo(first.id,{tags:['自制标签']});
  assert.deepEqual(f.store.getVideo(first.id).tags,['自制标签'],'新写的标签确实保存了');
  assert.deepEqual(f.store.tags(),[{tag:'自制标签',count:1}],'保存后进入可选清单');

  const second=video(f.store,{title:'第二个'});
  f.store.updateVideo(second.id,{tags:['自制标签','另一个']});
  assert.deepEqual(f.store.getVideo(second.id).tags,['自制标签','另一个']);
  assert.deepEqual(f.store.tags(),[{tag:'自制标签',count:2},{tag:'另一个',count:1}],'按使用次数排序');
});

test('标签清单去重、合并大小写差异，并忽略空标签',t=>{
  const f=fixture(t);
  const a=video(f.store,{title:'A',tags:['Travel','旅行']});
  const b=video(f.store,{title:'B',tags:['travel','  ']});
  const listed=f.store.tags();
  assert.deepEqual(listed.map(e=>e.tag),['Travel','旅行'],'同义大小写合并为首次写法');
  assert.equal(listed[0].count,2,'跨视频计数');
  assert.equal(listed.some(e=>!e.tag),false,'不把空标签列为候选');
  assert.deepEqual(f.store.getVideo(b.id).tags,['travel'],'store 自身仍保留原始写法');
  assert.equal(a.id!==b.id,true);
});

test('标签数量与长度上限由存储层强制',t=>{
  const f=fixture(t);
  const v=video(f.store,{title:'上限'});
  assert.throws(()=>f.store.updateVideo(v.id,{tags:Array.from({length:51},(_,i)=>`标签${i}`)}),/标签最多 50 个/);
  assert.throws(()=>f.store.updateVideo(v.id,{tags:['甲'.repeat(41)]}),/标签格式不正确或过长/);
  f.store.updateVideo(v.id,{tags:Array.from({length:50},(_,i)=>`标签${i}`)});
  assert.equal(f.store.getVideo(v.id).tags.length,50);
});

// 回归：曾经因为把 MAX_TAGS 声明删掉，打开编辑对话框直接报 "MAX_TAGS is not defined"。
test('app.js 能在假 DOM 中完整执行，不出现未声明的标识符',()=>{
  const {probe}=runAppInFakeDom();
  assert.equal(typeof probe.edit,'function');
  // 跨 context 的数组原型不同，比较长度与内容字符串即可
  assert.equal(probe.state.draftTags.length,0);
  assert.equal(probe.state.page,1);
});

test('打开编辑对话框会渲染已选标签、可选候选与输入联想',async()=>{
  const video={id:'11111111-1111-4111-8111-111111111111',title:'合成视频',tags:['旅行','自制标签'],groupId:null};
  const {probe,element}=runAppInFakeDom({api:async path=>{
    if(path==='/api/library')return{stats:{total:1,favorites:0,ungrouped:1,bytes:10,duration:0},groups:[],tags:[{tag:'旅行',count:3},{tag:'摄影',count:2},{tag:'城市',count:1}],warnings:[]};
    if(path.startsWith('/api/videos?'))return{items:[],total:0,page:1,pages:1,limit:24};
    if(path.startsWith('/api/videos/'))return video;
    throw new Error('未预期的请求 '+path);
  }});

  // 先跑一次 refresh，让已有标签清单进入 state（等价于页面正常启动后的状态）
  await probe.refresh();
  assert.equal(probe.state.tags.length,3,'已有标签清单来自 /api/library');

  await probe.edit(video.id);

  assert.equal(probe.state.draftTags.length,2);
  assert.equal(probe.state.draftTags[0],'旅行');
  assert.equal(probe.state.draftTags[1],'自制标签');
  assert.equal(probe.state.editing,video.id);
  assert.equal(element('edit-tags').value,'','输入框留给新增标签');
  assert.equal(element('edit-title').value,'合成视频');
  assert.equal(element('edit-dialog').open,true,'编辑对话框被打开');

  const chips=element('edit-tag-chips').innerHTML;
  assert.match(chips,/旅行/);
  assert.match(chips,/自制标签/);
  assert.match(chips,/data-tag-index="0"/);

  const suggestions=element('edit-tag-suggestions').innerHTML;
  assert.match(suggestions,/data-tag-add="摄影"/,'未选中的标签成为候选');
  assert.match(suggestions,/摄影 \(2\)/,'候选显示使用次数');
  assert.equal(/data-tag-add="旅行"/.test(suggestions),false,'已选标签不再作为候选');
  assert.equal(/data-tag-add="自制标签"/.test(suggestions),false,'自己写的已选标签也不再作为候选');

  // 联想清单 = 全库已有标签 + 该视频自己的标签（去重后）
  const datalist=element('tag-suggestions').children.map(o=>o.value).sort();
  assert.deepStrictEqual([...datalist],['城市','旅行','摄影','自制标签'].sort());
  assert.match(element('edit-tag-hint').textContent,/已选 2 个标签/);
  assert.match(element('edit-tag-hint').textContent,/最多 50 个/);
});



test('video cards expose the saved ratio and retain a safe fallback for legacy dimensions',async()=>{
 const items=[{id:'portrait',width:1080,height:1920},{id:'old'},{id:'invalid',width:Infinity,height:1}].map(v=>({title:v.id,tags:[],state:'ready',size:1,duration:1,progress:0,...v}));
 const f=runAppInFakeDom({api:async path=>path==='/api/library'?{stats:{total:3,favorites:0,ungrouped:3,bytes:3},groups:[],tags:[],warnings:[]}:{items,total:3,page:1,pages:1}});
 await f.probe.refresh();const html=f.element('video-grid').innerHTML;
 // 竖屏保持1080/1920，缺失尺寸仍退回16/9。
 assert.match(html,/<article[^>]*data-id="portrait"[^>]*data-ratio="0.5625"/);
 assert.equal(f.element('video-grid').querySelector('[data-id="portrait"] .thumbnail').style.aspectRatio,'0.5625');assert.match(html,/<article[^>]*data-id="old"[^>]*data-ratio="1.7777777777777777"/);
 assert.doesNotMatch(html,/Infinity|NaN/);
});

test('manually regenerating a legacy preview saves decoded width and height with duration',async()=>{
 const calls=[],f=runAppInFakeDom({extractPreview:async()=>({width:1080,height:1920,duration:30,cover:'synthetic-cover'}),api:async(path,method,body)=>{calls.push({path,method,body});if(path==='/api/library')return{stats:{total:0,favorites:0,ungrouped:0,bytes:0},groups:[],tags:[],warnings:[]};return{items:[],total:0,page:1,pages:1};}});
 const command={dataset:{command:'preview'},closest:s=>s==='.video-card'?{dataset:{id:'legacy'}}:{remove(){}}};
 await f.element('video-grid').onclick({target:{closest:s=>s==='[data-command]'?command:null}});
 const patch=calls.find(c=>c.method==='PATCH');assert.equal(patch.path,'/api/videos/legacy');assert.deepEqual(JSON.parse(JSON.stringify(patch.body)),{duration:30,width:1080,height:1920});
});
test('regeneration without a usable frame preserves the cover and still updates metadata',async()=>{
 const calls=[],f=runAppInFakeDom({extractPreview:async()=>({width:320,height:180,duration:6,cover:null,warning:'没有可用帧'}),api:async(path,method,body)=>{calls.push({path,method,body});if(path==='/api/library')return {stats:{total:0,favorites:0,ungrouped:0,bytes:0},groups:[],tags:[],warnings:[]};return {items:[],total:0,page:1,pages:1};}});const command={dataset:{command:'preview'},closest:s=>s==='.video-card'?{dataset:{id:'synthetic-black'}}:{remove(){}}};await f.element('video-grid').onclick({target:{closest:s=>s==='[data-command]'?command:null}});assert.equal(calls.some(call=>call.method==='PUT'),false);assert.equal(calls.find(call=>call.method==='PATCH')?.body.duration,6);
});

test('点选已有标签保持完整名称，不强制打开输入键盘',async()=>{
 const f=runAppInFakeDom({api:async()=>({title:'合成',tags:[],groupId:null})});
 await f.probe.edit('a');
 f.element('edit-tag-suggestions').onclick({target:{closest:()=>({dataset:{tagAdd:'旅行,摄影'}})}});
 assert.equal(JSON.stringify(f.probe.state.draftTags),JSON.stringify(['旅行,摄影']));
 assert.notEqual(f.document.activeElement,f.element('edit-tags'));
});
test('点选已有标签达到数量上限时提供可见提示',async()=>{
 const f=runAppInFakeDom({api:async()=>({title:'合成',tags:Array.from({length:50},(_,i)=>'标签'+i),groupId:null})});
 await f.probe.edit('a');
 f.element('edit-tag-suggestions').onclick({target:{closest:()=>({dataset:{tagAdd:'新标签'}})}});
 assert.equal(f.probe.state.draftTags.length,50);
 assert.match(f.element('edit-tag-hint').textContent,/已达上限.*先移除/);
});
test('点选普通已有标签后反馈加入成功且保持输入文字',async()=>{
 const f=runAppInFakeDom({api:async()=>({title:'合成',tags:[],groupId:null})});
 await f.probe.edit('a');f.element('edit-tags').value='待输入';
 f.element('edit-tag-suggestions').onclick({target:{closest:()=>({dataset:{tagAdd:'旅行'}})}});
 assert.equal(f.probe.state.draftTags[0],'旅行');
 assert.match(f.element('edit-tag-hint').textContent,/已加入.*旅行/);
 assert.equal(f.element('edit-tags').value,'待输入');
 assert.notEqual(f.document.activeElement,f.element('edit-tags'));
});

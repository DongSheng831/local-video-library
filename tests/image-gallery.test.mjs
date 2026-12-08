import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {aspectOf,applyJustifiedLayout,layoutRows} from '../public/image-layout.js';
function fixture(extra={}){const elements=new Map(),calls=[],pending=[],timers=[];
 const rows=[];
 const el=id=>{if(!elements.has(id))elements.set(id,{id,value:id==='sort'?'newest':'',textContent:'',innerHTML:'',hidden:false,disabled:false,style:{},dataset:{},classList:{toggle(){},add(){},remove(){}},rows,querySelectorAll(){return[];},querySelector(){return null;},insertAdjacentHTML(pos,html){this.innerHTML+=html;},replaceChildren(...nodes){if(!nodes.length)this.innerHTML='';},append(){},showModal(){},close(){},observe(){},getBoundingClientRect(){return{top:0,left:0,right:0,bottom:0};}});return elements.get(id);};
 const source=readFileSync(new URL('../public/image-gallery.js',import.meta.url),'utf8').replace(/^import .*;\s*$/gm,'').replace(/export function /g,'function ').split('\ninitSession().then')[0];
 const sandbox={document:{getElementById:el,addEventListener(){},querySelector:()=>null},window:{addEventListener(){},innerWidth:1600},URLSearchParams,escapeHtml:String,bytes:String,toast(){},clearTimeout(){},setTimeout:f=>{timers.push(f);return timers.length;},cancelAnimationFrame(){},requestAnimationFrame:f=>f(),ResizeObserver:undefined,IntersectionObserver:undefined,createImageViewer:({onChange,onClose})=>({current:null,loading:false,isOpen:false,neighbors:null,open(row){this.isOpen=true;this.current=row;onChange(row);return Promise.resolve(true);},async show(row){this.current=row;onChange(row);},setNeighbors(next){this.neighbors=next||null;},close(options={restoreFocus:true}){const last=this.current;this.isOpen=false;this.current=null;return onClose(last,options);},dismissFailure(){},clear(){this.current=null;}}),api:async path=>{calls.push(path);if(path==='/api/image-library')return{stats:{total:25,bytes:10},warnings:[]};return new Promise(resolve=>pending.push({path,resolve}));},aspectOf,applyJustifiedLayout,...extra};
 runInNewContext(source+'\nthis.factory=setupImageGallery;',sandbox);
 const densityButtons=['compact','comfortable','large'].map(value=>{const button=el('density-'+value);button.dataset.density=value;button.attributes={};button.setAttribute=(key,value)=>{button.attributes[key]=value;};return button;});
 el('density-controls').querySelectorAll=()=>densityButtons;
 const gallery=sandbox.factory();
 return {gallery,el,calls,pending,timers,tick:()=>new Promise(r=>setImmediate(r)),list:(row={id:'a',title:'A',state:'ready'},over={})=>({items:[row],total:25,page:1,pages:3,limit:60,...over})};}
const imageCalls=f=>f.calls.filter(p=>p.startsWith('/api/images?'));
const meta=f=>({stats:{total:25,bytes:10},warnings:[]});

async function returnFixture(extra={}){
 const f=fixture(extra),rows=[{id:'a',title:'A',state:'ready'},{id:'b',title:'B',state:'ready'}];
 const r=f.gallery.refresh(false);f.pending[0].resolve(f.list(rows[0],{items:rows,total:2,pages:1}));await r;
 const card={isConnected:true,hidden:false,disabled:false,scrolls:[],focuses:[],animations:[],getBoundingClientRect:()=>({width:300,height:200}),scrollIntoView(options){this.scrolls.push(options);},focus(options){this.focuses.push(options);},animate(...args){this.animations.push(args);}};
 f.el('thumbnails').querySelector=selector=>selector==='[data-image="b"]'?card:null;
 await f.gallery.viewer.open(rows[0]);await f.gallery.viewer.open(rows[1]);
 return {...f,card,rows};
}

test('用户关闭后定位最后成功项，不改变筛选排序，也不补请求列表',async()=>{
 const f=await returnFixture(),calls=f.calls.length;
 assert.equal(f.gallery.viewer.close(),true);assert.equal(f.card.scrolls.length,1);assert.equal(f.card.focuses.length,1);assert.equal(f.card.animations.length,1);
 assert.equal(f.calls.length,calls);assert.equal(f.el('search').value,'');assert.equal(f.el('sort').value,'newest');
});

test('未加载、删除中、失效或零尺寸节点不作为返回定位目标',async()=>{
 for(const invalid of ['unloaded','deleting','detached','hidden','zero']){
  const f=await returnFixture();
  if(invalid==='unloaded'){await f.gallery.viewer.open({id:'c',title:'C'});}
  if(invalid==='deleting')f.rows[1].state='deleting';
  if(invalid==='detached')f.card.isConnected=false;
  if(invalid==='hidden')f.card.hidden=true;
  if(invalid==='zero')f.card.getBoundingClientRect=()=>({width:0,height:0});
  assert.equal(f.gallery.viewer.close(),false,invalid);assert.equal(f.card.scrolls.length,0,invalid);
 }
});

test('切换筛选和程序关闭不滚动回旧列表，减少动画偏好不播放提示',async()=>{
 const f=await returnFixture();f.el('search').value='新';f.el('search').oninput();assert.equal(f.card.scrolls.length,0);
 const g=await returnFixture({matchMedia:()=>({matches:true})});assert.equal(g.gallery.viewer.close(),true);assert.equal(g.card.animations.length,0);assert.equal(g.card.focuses.length,1);
 const h=await returnFixture();assert.equal(h.gallery.viewer.close({restoreFocus:false}),false);assert.equal(h.card.scrolls.length,0);
});

test('列表刷新后不再包含成功项时交给查看器回退入口',async()=>{
 const f=await returnFixture(),r=f.gallery.refresh(false);f.pending.at(-1).resolve(f.list(f.rows[0],{total:1,pages:1}));await r;
 assert.equal(f.gallery.viewer.close(),false);assert.equal(f.card.scrolls.length,0);
});

test('删除唯一图片或最后一个筛选结果后，刷新完成再把焦点交给搜索框',async()=>{
 for(const query of ['', 'single']){
  let deleted=false,focuses=0;const row={id:'a',title:'single',state:'ready'},f=fixture({api:async(path,method)=>{
   if(path==='/api/image-library')return {stats:{total:deleted?0:1,bytes:10},warnings:[]};
   if(path.includes('/neighbors?'))return {previous:null,next:null,position:1,total:1};
   if(method==='DELETE'){deleted=true;return {ok:true};}
   return {items:deleted?[]:[row],total:deleted?0:1,page:1,pages:deleted?0:1,limit:60};
  }});
  f.el('search').focus=()=>{focuses++;assert.equal(f.el('load-status').textContent,'');};
  if(query){f.el('search').value=query;f.el('search').oninput();f.timers.at(-1)();await f.tick();}else await f.gallery.refresh(false);
  await f.gallery.viewer.open(row);f.el('lb-delete').onclick();await f.el('confirm-delete').onclick();
  assert.equal(deleted,true);assert.equal(f.gallery.viewer.isOpen,false);assert.equal(focuses,1,query||'unique');
 }
});

test('图片尺寸切换只重排已加载图片，不重新请求或清空列表，并保存选择',async()=>{
 const layouts=[],saved=[];
 const f=fixture({applyJustifiedLayout:(grid,options)=>layouts.push(options.target),localStorage:{getItem:()=>null,setItem:(key,value)=>saved.push([key,value])}});
 const refresh=f.gallery.refresh(false);f.pending[0].resolve(f.list());await refresh;
 const cards=f.el('thumbnails').innerHTML,calls=f.calls.length;
 assert.equal(f.el('density-comfortable').attributes['aria-pressed'],'true');
 f.el('density-large').onclick();
 assert.equal(layouts.at(-1),390);
 assert.equal(f.el('thumbnails').innerHTML,cards);
 assert.equal(f.calls.length,calls);
 assert.equal(f.el('density-large').attributes['aria-pressed'],'true');
 assert.equal(f.el('density-comfortable').attributes['aria-pressed'],'false');
 assert.deepEqual(saved,[['yingku.imageDensity','large']]);
});

test('恢复有效尺寸偏好，非法偏好回退舒适模式',()=>{
 for(const [stored,expected,target] of [['compact','compact',190],['large','large',390],['bad','comfortable',270]]){
  const layouts=[],f=fixture({localStorage:{getItem:()=>stored},applyJustifiedLayout:(grid,options)=>layouts.push(options.target)});
  f.gallery.relayout();assert.equal(layouts.at(-1),target);assert.equal(f.el('density-'+expected).attributes['aria-pressed'],'true');
 }
});

test('浏览器禁止本地存储时，尺寸切换仍可使用',()=>{
 const layouts=[],f=fixture({localStorage:{getItem(){throw new Error('blocked');},setItem(){throw new Error('blocked');}},applyJustifiedLayout:(grid,options)=>layouts.push(options.target)});
 assert.doesNotThrow(()=>f.el('density-compact').onclick());assert.equal(layouts.at(-1),190);
});

test('窄屏尺寸选择降低目标行高，窗口变宽后沿用所选模式',()=>{
 const layouts=[],screen={innerWidth:390,addEventListener(){}},f=fixture({window:screen,applyJustifiedLayout:(grid,options)=>layouts.push(options.target)});
 f.el('density-large').onclick();assert.equal(layouts.at(-1),260);
 screen.innerWidth=1600;f.gallery.relayout();assert.equal(layouts.at(-1),390);
});

test('late list responses after search change cannot restore old thumbnails or selection',async()=>{const f=fixture(),r=f.gallery.refresh(false);f.el('search').value='新搜索';f.el('search').oninput();f.pending[0].resolve(f.list());await r;assert.equal(f.el('thumbnails').innerHTML,'');assert.equal(f.gallery.viewer.current,null);assert.equal(f.gallery.viewer.isOpen,false);});

test('late neighbor responses after filter change cannot re-enable navigation',async()=>{const f=fixture();await f.gallery.viewer.show({id:'a',title:'A'});f.el('search').value='新';f.el('search').oninput();f.pending[0].resolve({currentId:'a',previous:{id:'p'},next:{id:'n'},position:3,total:25,page:1});await f.tick();assert.equal(f.el('lb-next').disabled,true);assert.equal(f.el('lb-prev').disabled,true);});

test('首屏只请求第一页，并显示已加载数量而不是页码',async()=>{
  const f=fixture();const r=f.gallery.refresh(false);
  assert.match(imageCalls(f)[0],/page=1/);
  f.pending[0].resolve(f.list());await r;
  assert.equal(f.el('thumbnails').innerHTML.includes('data-image="a"'),true);
  assert.equal(f.el('load-status').textContent,'已显示 1 / 25 张');
  assert.equal(f.el('load-more').hidden,false,'还有下一页时应保留手动加载入口');
});

test('触底加载会追加下一页，而不是重建整个列表',async()=>{
  const f=fixture();const r=f.gallery.refresh(false);f.pending[0].resolve(f.list());await r;
  const before=f.el('thumbnails').innerHTML;
  const more=f.gallery.loadMore();
  assert.match(imageCalls(f)[1],/page=2/,'第二次请求应为第 2 页');
  f.pending[1].resolve(f.list({id:'b',title:'B',state:'ready'},{page:2}));await more;
  const after=f.el('thumbnails').innerHTML;
  assert.equal(after.startsWith(before),true,'已有卡片应保留在原位');
  assert.equal(after.includes('data-image="b"'),true,'新卡片追加在后面');
  assert.equal(f.el('load-status').textContent,'已显示 2 / 25 张');
});

test('最后一批之后停止自动加载并提示已到底',async()=>{
  const f=fixture();const r=f.gallery.refresh(false);f.pending[0].resolve(f.list());await r;
  const more=f.gallery.loadMore();f.pending[1].resolve(f.list({id:'b',title:'B',state:'ready'},{page:3,pages:3}));await more;
  assert.equal(f.el('load-status').textContent,'已显示 2 / 25 张 · 已到底');
  assert.equal(f.el('load-more').hidden,true,'到底后不再显示加载入口');
  const callsBefore=imageCalls(f).length;
  await f.gallery.loadMore();
  assert.equal(imageCalls(f).length,callsBefore,'到底后不应再发请求');
});

test('一次只加载一页，加载中重复触发不会发重复请求',async()=>{
  const f=fixture();const r=f.gallery.refresh(false);f.pending[0].resolve(f.list());await r;
  const callsBefore=imageCalls(f).length;
  const first=f.gallery.loadMore();
  const second=f.gallery.loadMore();
  assert.equal(imageCalls(f).length,callsBefore+1,'加载中再次触底不应重复请求');
  assert.equal(f.el('load-more').textContent,'正在加载…');
  f.pending[1].resolve(f.list({id:'b',title:'B',state:'ready'},{page:2}));
  await Promise.all([first,second]);
  assert.equal(f.el('load-more').textContent,'加载更多');
});

test('改变搜索会重置为第一页并从空列表重新开始',async()=>{
  const f=fixture();const first=f.gallery.refresh(false);f.pending[0].resolve(f.list());await first;
  const more=f.gallery.loadMore();f.pending[1].resolve(f.list({id:'b',title:'B',state:'ready'},{page:2}));await more;
  assert.equal(f.el('load-status').textContent,'已显示 2 / 25 张');
  // 触发搜索防抖，再执行真正的过滤
  f.el('search').value='猫';f.el('search').oninput();
  f.timers[f.timers.length-1]();
  const request=imageCalls(f).find(p=>p.includes('%E7%8C%AB')||p.includes('q='));
  assert.ok(request,'搜索请求应带上关键词');
  assert.match(request,/page=1/,'搜索后应回到第一页');
  const last=f.pending[f.pending.length-1];
  last.resolve(f.list({id:'c',title:'C',state:'ready'},{total:1,pages:1}));
  await f.tick();
  assert.equal(f.el('load-status').textContent,'已显示 1 / 1 张 · 已到底');
});

test('加载过程中出现的失败会提示且不破坏已有列表',async()=>{
  const f=fixture();const r=f.gallery.refresh(false);f.pending[0].resolve(f.list());await r;
  const before=f.el('thumbnails').innerHTML;
  const more=f.gallery.loadMore();
  f.pending[1].resolve(Promise.reject(Object.assign(new Error('网络中断'),{status:500})));
  await more.catch(()=>{});
  assert.equal(f.el('thumbnails').innerHTML,before,'失败不应清空已显示的图片');
  assert.equal(f.el('load-more').textContent,'加载更多','失败后应可重试');
});

test('opening the lightbox requests neighbors and renders the filmstrip',async()=>{
  const f=fixture();const r=f.gallery.refresh(false);f.pending[0].resolve(f.list());await r;
  assert.match(f.el('lb-filmstrip').innerHTML,/data-film="a"/);
  await f.gallery.viewer.open({id:'a',title:'A',state:'ready'});
  assert.equal(f.calls.some(p=>p.includes('/api/images/a/neighbors')),true);
  // 页面刷新在后台也会发起定位请求；这里回应打开大图之后的那一次
  f.pending.at(-1).resolve({currentId:'a',previous:null,next:{id:'b'},position:1,total:25,page:2});await f.tick();
  assert.equal(f.el('lb-next').disabled,false);assert.equal(f.el('lb-counter').textContent,'1 / 25');
});

test('gallery feeds the viewer the neighbouring images for the stacked cards',async()=>{
  const f=fixture();const r=f.gallery.refresh(false);f.pending[0].resolve(f.list());await r;
  await f.gallery.viewer.open({id:'a',title:'A',state:'ready'});
  const previous={id:'p',title:'P',thumbType:'jpeg',thumbVersion:1};
  const next={id:'n',title:'N',thumbType:'jpeg',thumbVersion:1};
  f.pending.at(-1).resolve({currentId:'a',previous,next,position:2,total:25,page:1});await f.tick();
  const handed=f.gallery.viewer.neighbors;
  assert.ok(handed,'应把相邻图片交给查看器用于叠放');
  assert.equal(handed.previous.id,'p','上一张');
  assert.equal(handed.next.id,'n','下一张');
});

test('翻页控件已被移除，页面只保留加载入口',async()=>{
  const f=fixture();const r=f.gallery.refresh(false);f.pending[0].resolve(f.list());await r;
  assert.equal(f.calls.some(p=>/page-prev|page-next/.test(p)),false);
  const html=readFileSync(new URL('../public/images.html',import.meta.url),'utf8');
  assert.equal(/id="pagination"/.test(html),false,'不应再有分页容器');
  assert.match(html,/id="load-more"/);
  assert.match(html,/id="load-sentinel"/);
  assert.match(html,/id="load-status"/);
  const css=readFileSync(new URL('../public/image-styles.css',import.meta.url),'utf8');
  assert.equal(/#pagination/.test(css),false,'分页样式应一并清除');
});

test('filmstrip retains earlier thumbnails when the gallery appends another batch',async()=>{
 const f=fixture();const first=f.gallery.refresh(false);f.pending[0].resolve(f.list());await first;
 const next=f.gallery.loadMore();f.pending[1].resolve(f.list({id:'b',title:'B',state:'ready'},{page:2}));await next;
 assert.match(f.el('lb-filmstrip').innerHTML,/data-film="a"/);
 assert.match(f.el('lb-filmstrip').innerHTML,/data-film="b"/);
});

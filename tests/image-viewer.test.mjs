import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
function fixture(extra={}){const elements=new Map(),images=[],commits=[],deletions=[],steps=[],closes=[],timers=[],geometryCalls=[];
 class Image{style={values:{},setProperty(name,value){this.values[name]=value;},removeProperty(name){delete this.values[name];}};classList={add(){},remove(){},toggle(){}};naturalWidth=3200;naturalHeight=2000;constructor(){images.push(this);}removeAttribute(){this.src='';}remove(){this.removed=true;}addEventListener(){}getBoundingClientRect(){const w=parseFloat(this.style.width)||600,h=parseFloat(this.style.height)||375,a=parseFloat((this.style.transform||'').replace('rotate(',''))||0,c=Math.abs(Math.cos(a*Math.PI/180)),s=Math.abs(Math.sin(a*Math.PI/180));return{left:0,top:0,width:w*c+h*s,height:w*s+h*c};}}
 const ev={addEventListener(){},removeEventListener(){}};
 const el=id=>{if(!elements.has(id))elements.set(id,{id,textContent:'',innerHTML:'',hidden:id==='lb-rotation-panel',disabled:!['lb-download','lb-more-toggle','lb-close'].includes(id),open:false,style:{values:{},setProperty(name,value){this.values[name]=value;},removeProperty(name){delete this.values[name];}},dataset:{},classList:{tokens:new Set(),add(x){this.tokens.add(x);},remove(x){this.tokens.delete(x);},contains(x){return this.tokens.has(x);},toggle(x,on){if(on)this.add(x);else this.remove(x);}},attributes:{},setAttribute(k,v){this.attributes[k]=v;},removeAttribute(k){delete this.attributes[k];},replaceChildren(...children){this.children=children;},append(...children){this.children=children;},querySelector(selector){return cardFor(selector);},contains(node){return node===this||Boolean(node?.id?.startsWith('lb-'));},querySelectorAll(selector){if(this.id==='lightbox'&&selector.startsWith('button'))return ['lb-fit','lb-actual','lb-close'].map(el).filter(e=>!e.disabled);return cardList(selector);},showModal(){},addEventListener(name,fn){(this.listeners??={})[name]=fn;},fire(name,event={}){this.listeners?.[name]?.({type:name,preventDefault(){},...event});},setPointerCapture(){},focus(){this.focused=true;document.activeElement=this;},isConnected:true,scrollLeft:0,scrollTop:0,clientWidth:1600,clientHeight:1000,getBoundingClientRect(){return{top:0,left:0,right:0,bottom:0,width:1600,height:1000};}});return elements.get(id);};
 // 查看器会按 .lb-stack-card.previous / .next 取两侧卡片
 const cardFor=selector=>{
   if(selector==='.lb-stack-card.previous'){const card=el('lb-card-previous');card.dataset.step='previous';return card;}
   if(selector==='.lb-stack-card.next'){const card=el('lb-card-next');card.dataset.step='next';return card;}
   return null;
 };
 // 渲染后按 [data-step] 取卡片：只要有邻居就返回对应卡片
 const cardList=selector=>{
   if(selector!=='[data-step]')return [];
   const list=[];
   if(/lb-stack-card previous/.test(el('lb-stack').innerHTML))list.push(el('lb-card-previous'));
   if(/lb-stack-card next/.test(el('lb-stack').innerHTML))list.push(el('lb-card-next'));
   return list;
 };
 const body={style:{}};
 const source=readFileSync(new URL('../public/image-viewer.js',import.meta.url),'utf8').replace(/^import .*;\s*$/gm,'').replace(/export function /g,'function ');
 const geometry={main:{width:600,height:400},previous:{left:-336,top:0,width:528,height:352},next:{left:336,top:0,width:528,height:352}};
 // 记录文档级监听，便于测试 Esc / 点击外部收起浮层
 const docListeners={};
 const document={activeElement:body,getElementById:el,createElement:tag=>({tag}),body,querySelector(){return el("delete-dialog").open?el("delete-dialog"):null;},addEventListener(name,fn){(docListeners[name]??=[]).push(fn);}};
 const sandbox={document,Image,requestAnimationFrame:fn=>fn(),setTimeout:fn=>{timers.push(fn);return timers.length;},clearTimeout(){},window:ev,globalThis:{},IntersectionObserver:undefined,ResizeObserver:undefined,stackGeometry:(stage,image,options)=>{geometryCalls.push(options);return geometry;}};
 Object.assign(sandbox,extra);sandbox.globalThis=sandbox;
 runInNewContext(source+'\nthis.factory=createImageViewer;',sandbox);
 const viewer=sandbox.factory({onChange:r=>commits.push(r.id),onDeleteRequest:r=>deletions.push(r.id),onStep:d=>steps.push(d),onClose:r=>{closes.push(r);return extra.onClose?.(r);}});
 return {geometryCalls,doc:document,viewer,el,images,commits,deletions,steps,closes,body,timers,registerGallery(){sandbox.createImageViewer=()=>viewer;sandbox.aspectOf=()=>1;sandbox.applyJustifiedLayout=()=>{};sandbox.URLSearchParams=URLSearchParams;const source=readFileSync(new URL('../public/image-gallery.js',import.meta.url),'utf8').replace(/^import .*;\s*$/gm,'').replace(/export function /g,'function ').split('\ninitSession().then')[0];runInNewContext(source+'\nsetupImageGallery();',sandbox);},fireDoc:(name,event={})=>{const e={defaultPrevented:false,target:{closest:()=>null},preventDefault(){this.defaultPrevented=true;},...event};for(const fn of docListeners[name]??[])fn(e);},flush:()=>{const pending=timers.splice(0);for(const fn of pending)fn();}};}
test('候选加载和失败不改变成功画面的标题、尺寸及普通操作目标',async()=>{
 const f=fixture(),a=f.viewer.open({id:'a',title:'A'});
 assert.equal(f.el('lb-title').textContent,'');assert.equal(f.el('lb-dimensions').textContent,'');assert.equal(f.el('lb-delete').disabled,true);
 f.images[0].onload();await a;const dimensions=f.el('lb-dimensions').textContent;
 const b=f.viewer.show({id:'b',title:'B'});
 assert.equal(f.el('lb-title').textContent,'A');assert.equal(f.el('lb-dimensions').textContent,dimensions);assert.equal(f.el('lb-download').href,'/image-media/a?download=1');assert.match(f.el('lb-status').textContent,/正在加载：B/);
 f.images[1].onerror();await b;
 assert.equal(f.el('lb-title').textContent,'A');assert.match(f.el('lb-status').textContent,/B.*无法显示.*仍在显示.*A/);
 const [download,remove]=f.el('lb-status').children;assert.equal(download.href,'/image-media/b?download=1');assert.match(download.textContent,/B/);assert.match(remove.textContent,/B/);remove.onclick();assert.deepEqual(f.deletions,['b']);
 const c=f.viewer.show({id:'c',title:'C'}),late=f.images[2].onload,d=f.viewer.show({id:'d',title:'D'});late();assert.equal(f.el('lb-title').textContent,'A');f.images[3].onload();await Promise.all([c,d]);assert.equal(f.el('lb-title').textContent,'D');assert.equal(f.el('lb-download').href,'/image-media/d?download=1');
});

test('关闭前传递最后成功项，失败候选和关闭后迟到回调不能成为返回项',async()=>{
 const f=fixture(),a=f.viewer.open({id:'a',title:'A'});f.images[0].onload();await a;
 const b=f.viewer.show({id:'b',title:'B'});f.images[1].onload();await b;
 const c=f.viewer.show({id:'c',title:'C'}),late=f.images[2].onload;f.viewer.close();await c;late();assert.equal(f.closes[0].id,'b');
 const d=f.viewer.open({id:'d',title:'D'});late();assert.equal(f.el('lb-title').textContent,'');f.images[3].onload();await d;assert.equal(f.el('lb-title').textContent,'D');
});

test('图库处理返回定位后，查看器不再把焦点覆盖回原入口',async()=>{
 const f=fixture({onClose:()=>true}),entry=f.el('thumbnail-a');entry.focus();const a=f.viewer.open({id:'a',title:'A'});f.images[0].onload();await a;
 entry.focused=false;f.viewer.close();assert.equal(entry.focused,false);
});

test('默认使用专注单图隐藏侧图，切到叠放保存偏好且不重新加载或重置缩放旋转',async()=>{
 const saved=[],f=fixture({localStorage:{getItem:()=>null,setItem:(...args)=>saved.push(args)}}),a=f.viewer.open({id:'a',title:'A'});f.images[0].onload();await a;
 assert.equal(f.el('lb-mode-focus').attributes['aria-pressed'],'true');assert.equal(f.el('lb-stack').hidden,true);
 f.el('lb-mode-stack').onclick();assert.equal(f.el('lb-stack').hidden,false);assert.equal(f.el('lb-mode-stack').attributes['aria-pressed'],'true');assert.deepEqual(saved,[['yingku.imageViewMode','stack']]);
 f.el('lb-actual').onclick();f.el('lb-rotate-right').onclick();const image=f.images[0],width=image.style.width,transform=image.style.transform;
 f.el('lb-mode-focus').onclick();assert.equal(f.el('lb-stack').hidden,true);assert.equal(image.style.width,width);assert.equal(image.style.transform,transform);assert.equal(f.images.length,1);
 f.el('lb-mode-stack').onclick();f.el('lb-rotate-reset').onclick();f.el('lb-fit').onclick();assert.equal(f.el('lb-stack').hidden,false);
 f.el('lb-mode-focus').onclick();f.viewer.close();const b=f.viewer.open({id:'b',title:'B'});f.images[1].onload();await b;assert.equal(f.el('lb-stack').hidden,true);
});

test('观看模式恢复有效偏好，非法值回退专注，存储受限仍能切换',async()=>{
 for(const [stored,mode] of [['focus','focus'],['stack','stack'],['bad','focus']]){const f=fixture({localStorage:{getItem:()=>stored}});assert.equal(f.el('lb-mode-'+mode).attributes['aria-pressed'],'true');}
 const f=fixture({localStorage:{getItem(){throw Error('blocked');},setItem(){throw Error('blocked');}}});assert.doesNotThrow(()=>f.el('lb-mode-stack').onclick());assert.equal(f.el('lb-mode-stack').attributes['aria-pressed'],'true');
});

test('切图加载状态随成功、失败和关闭正确结束，迟到回调不清除新请求状态',async()=>{
 const f=fixture(),first=f.viewer.open({id:'a',title:'A'}),late=f.images[0].onload;
 assert.equal(f.el('lightbox').attributes['aria-busy'],'true');
 const second=f.viewer.show({id:'b',title:'B'});late();
 assert.equal(f.el('lightbox').attributes['aria-busy'],'true');
 f.images[1].onload();await second;await first;
 assert.equal(f.el('lightbox').attributes['aria-busy'],'false');
 const failed=f.viewer.show({id:'bad',title:'Bad'});f.images[2].onerror();await failed;
 assert.equal(f.el('lightbox').attributes['aria-busy'],'false');
 const pending=f.viewer.show({id:'c',title:'C'});f.viewer.close();await pending;
 assert.equal(f.el('lightbox').attributes['aria-busy'],'false');
});

test('查看器明确标记适应和原尺寸模式，手动缩放后不误标原尺寸',async()=>{
 const f=fixture(),load=f.viewer.open({id:'a',title:'A'});f.images[0].onload();await load;
 assert.equal(f.el('lb-fit').attributes['aria-pressed'],'true');
 assert.equal(f.el('lb-actual').attributes['aria-pressed'],'false');
 f.el('lb-actual').onclick();assert.equal(f.el('lb-fit').attributes['aria-pressed'],'false');assert.equal(f.el('lb-actual').attributes['aria-pressed'],'true');
 f.el('lb-zoom-in').onclick();assert.equal(f.el('lb-actual').attributes['aria-pressed'],'false');
 f.el('lb-fit').onclick();assert.equal(f.el('lb-fit').attributes['aria-pressed'],'true');
 f.viewer.close();assert.equal(f.el('lb-fit').attributes['aria-pressed'],'false');
});

test('viewer retains old original until next has loaded and ignores superseded decode events',async()=>{
 const f=fixture(),a=f.viewer.show({id:'a',title:'A'});f.images[0].onload();await a;
 assert.equal(f.viewer.current.id,'a');
 const b=f.viewer.show({id:'b',title:'B'}),late=f.images[1].onload,c=f.viewer.show({id:'c',title:'C'});
 assert.equal(f.viewer.loading,true,'新图未解码完成前仍处于加载中');
 late();assert.equal(f.viewer.current.id,'a','被取代的解码事件不得改变当前图片');
 f.images[2].onload();await Promise.all([b,c]);assert.equal(f.viewer.current.id,'c');assert.deepEqual(f.commits,['a','c']);
 // 同一时刻只允许一层持有图片：被取代的加载不会留下残留
 const layers=[f.el('lb-layer-a'),f.el('lb-layer-b')];
 const holding=layers.filter(layer=>(layer.children||[]).length);
 assert.equal(holding.length,1,'加载被取代后不应残留第二个图层');
 assert.equal(holding[0].children[0],f.images[2]);
});

test('切图加载期间保留当前画面，成功后回收旧层',async()=>{
 const f=fixture(),a=f.viewer.show({id:'a',title:'A'});f.images[0].onload();await a;
 const b=f.viewer.show({id:'b',title:'B'});
 assert.equal(f.el('lb-layer-a').style.opacity,'1','新图开始加载时旧图继续可见');
 assert.equal((f.el('lb-layer-a').children||[])[0],f.images[0],'旧图在新图解码完成前仍保留');
 f.images[1].onload();await b;
 assert.equal((f.el('lb-layer-b').children||[])[0],f.images[1],'新图进入另一图层');
 f.flush();
 assert.equal((f.el('lb-layer-a').children||[]).length,0,'过渡结束后旧层被清空');
 assert.equal((f.el('lb-layer-b').children||[])[0],f.images[1],'当前图片不受影响');
});
test('failed decoding offers original download, preserves old image; clear cancels loading',async()=>{
 const f=fixture(),a=f.viewer.show({id:'a',title:'A'});f.images[0].onload();await a;const b=f.viewer.show({id:'bad',title:'bad'});f.images[1].onerror();assert.equal(await b,false);assert.equal(f.viewer.current.id,'a');assert.match(f.el('lb-status').textContent,/无法显示/);
 const c=f.viewer.show({id:'c',title:'C'}),late=f.images[2].onload;f.viewer.clear();late();await c;assert.equal(f.viewer.current,null);
});
test('放大可以持续进行，不会卡在固定倍数后失效',async()=>{
 const f=fixture();const p=f.viewer.open({id:'a',title:'A'});f.images[0].onload();await p;
 const image=f.images[0];
 // 先切到 100%（3200 像素宽），再连续放大：旧的实现把倍率硬卡在 8 倍，
 // 也就是宽 25600 像素，之后连点多次都不再变化
 f.el('lb-actual').onclick();
 const widths=[];
 let previous=parseFloat(image.style.width);
 assert.equal(previous,3200,'100% 应为原始像素宽度');
 for(let i=0;i<10;i++){
   f.el('lb-zoom-in').onclick();
   const width=parseFloat(image.style.width);
   assert.ok(width>previous,`第 ${i+1} 次放大后应变大：${previous} → ${width}`);
   previous=width;
   widths.push(width);
 }
 assert.ok(widths.at(-1)>25600,`连续放大应超过旧的固定上限（3200×8），实际 ${widths.at(-1)}`);
 // 缩回时同样逐步生效
 f.el('lb-zoom-out').onclick();
 assert.ok(parseFloat(image.style.width)<widths.at(-1),'缩小也应生效');
});

test('放大到物理上限后不再变化，且渲染尺寸始终合法',async()=>{
 const f=fixture();const p=f.viewer.open({id:'a',title:'A'});f.images[0].onload();await p;
 for(let i=0;i<200;i++)f.el('lb-zoom-in').onclick();
 const width=parseFloat(f.images[0].style.width);
 const height=parseFloat(f.images[0].style.height);
 assert.ok(width>0&&height>0,'不应出现非法尺寸');
 assert.ok(Number.isFinite(width)&&Number.isFinite(height),'尺寸必须是有限数值');
 // 到达上限后再点也不会继续变大（上限本身已远大于旧的固定 8 倍）
 const before=width;
 f.el('lb-zoom-in').onclick();
 assert.equal(parseFloat(f.images[0].style.width),before,'到达上限后应保持不变');
});

test('工具栏收敛：角度滑块默认收起，点按后才展开',async()=>{
 const f=fixture();const p=f.viewer.open({id:'a',title:'A'});f.images[0].onload();await p;
 const panel=f.el('lb-rotation-panel'),toggle=f.el('lb-angle-toggle');
 assert.equal(panel.hidden,true,'角度滑块默认应收起，避免顶部拥挤');
 toggle.onclick();
 assert.equal(panel.hidden,false,'点按后应展开角度滑块');
 assert.equal(f.el('lb-rotation').focused,true,'展开后应把焦点交给滑块');
 toggle.onclick();
 assert.equal(panel.hidden,true,'再次点按应收起');
 // 旋转按钮在滑块收起时仍然可用
 assert.equal(f.el('lb-rotate-left').disabled,false);
 f.el('lb-rotate-left').onclick();
 assert.equal(f.el('lb-rotation-label').textContent,'-90°','收起状态下仍能左转');
});

test('下载与删除收进「更多」，且能从菜单触达',async()=>{
 const f=fixture();const p=f.viewer.open({id:'a',title:'A'});f.images[0].onload();await p;
 assert.equal(f.el('lb-more').open,false,'「更多」默认应收起');
 // 加载完成后下载与删除都应可用（它们现在收在「更多」菜单里）
 assert.equal(f.el('lb-delete').disabled,false,'删除按钮在加载完成后应可用');
 assert.equal(f.el('lb-download').disabled,false,'下载在加载完成后应可用');
 assert.equal(f.el('lb-download').href,'/image-media/a?download=1','下载应指向当前图片');
 // 图片未加载完成时，菜单内的操作也应禁用
 f.viewer.clear();
 assert.equal(f.el('lb-delete').disabled,true,'清空后删除应禁用');
});

test('打开「更多」会收起角度滑块，Esc 与点击外部都能收起',async()=>{
 const f=fixture();const p=f.viewer.open({id:'a',title:'A'});f.images[0].onload();await p;
 f.el('lb-angle-toggle').onclick();
 assert.equal(f.el('lb-rotation-panel').hidden,false);
 // 打开「更多」时角度滑块收起，两个浮层不叠加
 f.el('lb-more').open=true;
 f.el('lb-more').fire('toggle');
 assert.equal(f.el('lb-rotation-panel').hidden,true,'打开「更多」应收起角度滑块');
 assert.equal(f.el('lb-download').focused,true,'菜单展开后焦点进入菜单');
 // Esc 关闭菜单
 f.fireDoc('keydown',{key:'Escape'});
 assert.equal(f.el('lb-more').open,false,'Esc 应收起「更多」');
 // Esc 收起角度滑块
 f.el('lb-angle-toggle').onclick();
 assert.equal(f.el('lb-rotation-panel').hidden,false);
 f.fireDoc('keydown',{key:'Escape'});
 assert.equal(f.el('lb-rotation-panel').hidden,true,'Esc 应收起角度滑块');
 assert.equal(f.el('lb-angle-toggle').focused,true,'收起后焦点回到触发按钮');
 // 点击外部收起「更多」
 f.el('lb-more').open=true;
 f.fireDoc('click',{target:{closest:()=>null}});
 assert.equal(f.el('lb-more').open,false,'点击菜单外应收起');
});

test('未加载图片时新增控件同样处于禁用状态',()=>{
 const f=fixture();
 for(const id of ['lb-fit','lb-actual','lb-zoom-out','lb-zoom-in','lb-rotate-left','lb-rotate-right','lb-angle-toggle','lb-rotation','lb-rotate-reset','lb-delete']){
   assert.equal(f.el(id).disabled,true,`${id} 在未加载时应禁用`);
 }
 assert.equal(f.el('lb-rotation-panel').hidden,true,'未加载时角度滑块不应展开');
});

test('100 percent uses decoded natural dimensions rather than uploaded metadata',async()=>{
 const f=fixture(),a=f.viewer.show({id:'a',title:'A',width:1,height:1});f.images[0].onload();await a;f.el('lb-actual').onclick();assert.equal(f.images[0].style.width,'3200px');assert.match(f.el('lb-dimensions').textContent,/3200 × 2000/);
});

test('zoom expands the scrollable picture area to reach the full original',async()=>{
 const f=fixture(),a=f.viewer.open({id:'a',title:'A'});f.images[0].onload();await a;
 f.el('lb-actual').onclick();
 assert.equal(f.el('lb-host').style.width,'3200px');
 assert.equal(f.el('lb-host').style.height,'2000px');
 f.el('lb-zoom-in').onclick();
 assert.equal(f.el('lb-host').style.width,'4000px');
 assert.equal(f.el('lb-host').style.height,'2500px');
 f.el('lb-fit').onclick();
 assert.equal(f.el('lb-host').style.width,'');
 assert.equal(f.el('lb-host').style.height,'');
});

test('first zoom uses the picture currently displayed in fit mode instead of the full stage',async()=>{
 const f=fixture(),a=f.viewer.open({id:'a',title:'A'});f.images[0].onload();await a;
 // The fitted image is 600px wide because the side cards share the stage.
 f.el('lb-zoom-in').onclick();
 assert.equal(f.images[0].style.width,'750px');
 f.el('lb-fit').onclick();
 f.el('lb-stage').fire('wheel',{deltaY:-1,clientX:300,clientY:200,preventDefault(){}});
 assert.equal(f.images[0].style.width,'720px');
});

test('rotation swaps the scrollable bounds while preserving original scale and download',async()=>{
 const f=fixture(),p=f.viewer.open({id:'a',title:'A'});f.images[0].onload();await p;
 f.el('lb-actual').onclick();const download=f.el('lb-download').href;
 assert.equal(typeof f.el('lb-rotate-right').onclick,'function','rotation control is available');
 f.el('lb-rotate-right').onclick();
 assert.equal(f.el('lb-host').style.width,'2000px');assert.equal(f.el('lb-host').style.height,'3200px');
 assert.equal(f.images[0].style.transform,'rotate(90deg)');assert.equal(f.images[0].style.width,'3200px');
 assert.equal(f.el('lb-download').href,download,'view rotation leaves original download unchanged');
 f.el('lb-zoom-in').onclick();assert.equal(f.el('lb-host').style.width,'2500px');assert.equal(f.el('lb-host').style.height,'4000px');
 f.el('lb-rotate-left').onclick();assert.equal(f.images[0].style.transform,'');
 assert.equal(f.el('lb-host').style.width,'4000px');assert.equal(f.el('lb-host').style.height,'2500px');
});

test('rotation in fit mode keeps the whole picture inside the stage and resets on next image',async()=>{
 const f=fixture(),p=f.viewer.open({id:'a',title:'A'});f.images[0].onload();await p;
 assert.equal(typeof f.el('lb-rotate-right').onclick,'function','rotation control is available');
 f.el('lb-rotate-right').onclick();
 assert.equal(f.el('lb-host').style.width,'625px');assert.equal(f.el('lb-host').style.height,'1000px');
 f.el('lb-zoom-in').onclick();assert.equal(f.images[0].style.width,'1250px');
 f.el('lb-fit').onclick();assert.equal(f.el('lb-host').style.height,'1000px');
 const next=f.viewer.show({id:'b',title:'B'});f.images[1].onload();await next;
 assert.equal(f.images[1].style.transform,'');assert.equal(f.el('lb-host').style.width,'');
 f.el('lb-rotate-left').onclick();assert.equal(f.images[1].style.transform,'rotate(-90deg)');
 f.viewer.close();const reopened=f.viewer.open({id:'b',title:'B'});f.images[2].onload();await reopened;
 assert.equal(f.images[2].style.transform,'');
});

test('four quarter turns return to the original fit view and inactive rotations do nothing',async()=>{
 const f=fixture();assert.equal(typeof f.el('lb-rotate-right').onclick,'function');
 f.el('lb-rotate-right').onclick();assert.equal(f.viewer.current,null);
 const p=f.viewer.open({id:'a',title:'A'});f.images[0].onload();await p;
 for(let i=0;i<4;i++)f.el('lb-rotate-right').onclick();
 assert.equal(f.images[0].style.transform,'');assert.equal(f.el('lb-host').style.width,'');
 assert.equal(f.el('lb-zoom-label').textContent,'适应');
});

test('closing preserves the permanent picture layers for the next opening',async()=>{
 const f=fixture(),host=f.el('lb-host');host.children=[f.el('lb-layer-a'),f.el('lb-layer-b')];
 const first=f.viewer.open({id:'a',title:'A'});f.images[0].onload();await first;f.viewer.close();
 assert.deepEqual(host.children.map(layer=>layer.id),['lb-layer-a','lb-layer-b']);
 assert.equal(f.el('lb-layer-a').children.length,0);
 assert.equal(f.el('lb-layer-b').children.length,0);
 const second=f.viewer.open({id:'b',title:'B'});f.images[1].onload();await second;
 assert.equal(f.el('lb-layer-a').children[0],f.images[1]);
});
test('failed image delete request targets that image for both empty and retained-current viewers',async()=>{
 for(const keep of [false,true]){const f=fixture();if(keep){const a=f.viewer.show({id:'a',title:'A'});f.images[0].onload();await a;}
 const b=f.viewer.show({id:'bad',title:'坏图'});f.images.at(-1).onerror();await b;
 f.el('lb-status').children.find(c=>c.tag==='button').onclick();assert.deepEqual(f.deletions,['bad']);assert.equal(f.viewer.current?.id,keep?'a':undefined);f.viewer.dismissFailure('bad');assert.equal(f.el('lb-status').textContent,'');}
});
test('open locks the page, close button and blank stage click exit, swipe navigates',async()=>{
 const f=fixture();const p=f.viewer.open({id:'a',title:'A',thumbType:'jpeg',thumbVersion:1});
 assert.equal(f.el('lightbox').hidden,false);assert.equal(f.viewer.isOpen,true);assert.equal(f.body.style.overflow,'hidden');assert.match(f.el('lb-placeholder').src,/image-thumbnails\/a/);
 f.images[0].onload();await p;assert.match(f.images[0].src,/image-media\/a/);
 f.el('lb-close').onclick();assert.equal(f.viewer.isOpen,false);assert.equal(f.el('lightbox').hidden,true);assert.equal(f.body.style.overflow,'');assert.equal(f.closes.length,1);
 const q=f.viewer.open({id:'b',title:'B'});f.images[1].onload();await q;
 const stage=f.el('lb-stage');
 stage.fire('click',{target:stage});assert.equal(f.viewer.isOpen,false);
 const r=f.viewer.open({id:'c',title:'C'});f.images[2].onload();await r;
 stage.fire('pointerdown',{clientX:300,clientY:200,pointerId:1,pointerType:'touch',button:0,target:stage});
 stage.fire('pointermove',{clientX:120,clientY:212,pointerId:1,pointerType:'touch'});
 stage.fire('pointerup',{clientX:120,clientY:212,pointerId:1,pointerType:'touch'});
 assert.deepEqual(f.steps,['next']);assert.equal(f.viewer.isOpen,true);
});

test('前后两张以叠加卡片呈现，点击即翻页，放大后自动收起',async()=>{
 const f=fixture();const p=f.viewer.open({id:'b',title:'B'});f.images[0].onload();await p;
 f.el('lb-mode-stack').onclick();
 f.viewer.setNeighbors({previous:{id:'a',title:'A',thumbType:'jpeg',thumbVersion:2},next:{id:'c',title:'C',thumbType:'jpeg',thumbVersion:3}});
 const stack=f.el('lb-stack');
 assert.match(stack.innerHTML,/class="lb-stack-card previous"/);
 assert.match(stack.innerHTML,/class="lb-stack-card next"/);
 assert.match(stack.innerHTML,/image-thumbnails\/a\?v=2/);
 assert.match(stack.innerHTML,/image-thumbnails\/c\?v=3/);
 assert.equal(stack.hidden,false,'适应窗口时应显示两侧叠放');
 // 放大后收起，回到适应窗口再出现
 f.el('lb-actual').onclick();
 assert.equal(stack.hidden,true,'放大查看细节时不应再叠放');
 f.el('lb-fit').onclick();
 assert.equal(stack.hidden,false,'回到适应窗口后恢复叠放');
 // 点两侧卡片即翻页
 f.el('lb-card-previous').onclick({stopPropagation(){}});
 f.el('lb-card-next').onclick({stopPropagation(){}});
 assert.deepEqual(f.steps,['previous','next']);
 // 缺少缩略图的一侧不生成卡片
 f.viewer.setNeighbors({previous:null,next:{id:'c',title:'C'}});
 assert.equal(/lb-stack-card previous/.test(stack.innerHTML),false);
 assert.equal(/lb-stack-card next/.test(stack.innerHTML),false,'没有缩略图就不出现卡片');
 f.viewer.close();
 assert.equal(stack.hidden,true,'关闭后不显示叠放');
});

test('叠放尺寸按图片真实比例落到内联样式上',async()=>{
 const f=fixture();const p=f.viewer.open({id:'b',title:'B'});f.images[0].onload();await p;
 f.viewer.setNeighbors({previous:{id:'a',title:'A',thumbType:'jpeg',thumbVersion:1},next:{id:'c',title:'C',thumbType:'jpeg',thumbVersion:1}});
 const stack=f.el('lb-host');
 assert.equal(stack.style.values['--lb-main-width'],'600px','主图宽度应来自几何计算');
 assert.equal(stack.style.values['--lb-main-height'],'400px','主图高度应来自几何计算');
 assert.equal(f.el('lb-card-previous').style.width,'528px','卡片宽度应来自几何计算');
 assert.equal(f.el('lb-card-previous').style.left,'calc(50% + -336px)','卡片位置应来自几何计算的左右偏移');
});


test('free angle rotation fits diagonal bounds and reset retains the current zoom',async()=>{
 const f=fixture(),p=f.viewer.open({id:'a',title:'A'});f.images[0].onload();await p;
 assert.equal(typeof f.el('lb-rotation').oninput,'function','free rotation is available');
 f.el('lb-rotation').value='45';f.el('lb-rotation').oninput();
 assert.equal(f.images[0].style.transform,'rotate(45deg)');
 assert.equal(f.el('lb-host').style.width,'1000px');assert.equal(f.el('lb-host').style.height,'1000px');
 f.el('lb-actual').onclick();assert.equal(f.el('lb-host').style.width,'3677px');assert.equal(f.el('lb-host').style.height,'3677px');
 f.el('lb-rotate-reset').onclick();assert.equal(f.images[0].style.transform,'');
 assert.equal(f.el('lb-host').style.width,'3200px');assert.equal(f.el('lb-host').style.height,'2000px');
 assert.equal(f.el('lb-rotation').value,'0');
});

test('failed next image retains the current rotation, zoom and original download',async()=>{
 const f=fixture(),p=f.viewer.open({id:'a',title:'A'});f.images[0].onload();await p;
 f.el('lb-rotation').value='37';f.el('lb-rotation').oninput();f.el('lb-actual').onclick();
 const download=f.el('lb-download').href,next=f.viewer.show({id:'bad',title:'Bad'});f.images[1].onerror();await next;
 assert.equal(f.viewer.current.id,'a');assert.equal(f.images[0].style.transform,'rotate(37deg)');
 assert.equal(f.images[0].style.width,'3200px');assert.equal(f.el('lb-rotation').value,'37');
 assert.equal(f.el('lb-download').href,download);
});

test('the positive slider endpoint stays at the right edge instead of jumping to negative 180',async()=>{
 const f=fixture(),p=f.viewer.open({id:'a',title:'A'});f.images[0].onload();await p;
 f.el('lb-rotation').value='180';f.el('lb-rotation').oninput();
 assert.equal(f.el('lb-rotation').value,'180');assert.equal(f.images[0].style.transform,'rotate(180deg)');
});


test('Escape uses real viewer-then-gallery listeners to close only one layer at a time',async()=>{
 for(const panel of ['more','angle']){
  const f=fixture();f.registerGallery();const p=f.viewer.open({id:'a',title:'A'});f.images[0].onload();await p;
  if(panel==='more'){f.el('lb-more').open=true;f.el('lb-more').fire('toggle');}else f.el('lb-angle-toggle').onclick();
  f.fireDoc('keydown',{key:'Escape'});assert.equal(f.viewer.isOpen,true,'first Escape only dismisses the panel');
  assert.equal(f.el('lb-more').open,false);assert.equal(f.el('lb-rotation-panel').hidden,true);
  f.fireDoc('keydown',{key:'Escape'});assert.equal(f.viewer.isOpen,false);
 }
});

test('Escape leaves native delete dialogs and modified key presses alone',async()=>{
 const f=fixture();f.registerGallery();const p=f.viewer.open({id:'a',title:'A'});f.images[0].onload();await p;
 f.el('lb-more').open=true;f.el('delete-dialog').open=true;f.fireDoc('keydown',{key:'Escape'});
 assert.equal(f.el('lb-more').open,true);assert.equal(f.viewer.isOpen,true);
 f.el('delete-dialog').open=false;f.fireDoc('keydown',{key:'Escape',ctrlKey:true});assert.equal(f.el('lb-more').open,true);
});

test('idle controls hide, activity restores them, and open angle panels keep them visible',async()=>{
 const f=fixture(),p=f.viewer.open({id:'a',title:'A'});f.images[0].onload();await p;
 f.flush();assert.equal(f.el('lightbox').classList.contains('controls-hidden'),true);
 f.el('lightbox').fire('pointermove',{type:'pointermove',target:f.el('lb-stage')});
 assert.equal(f.el('lightbox').classList.contains('controls-hidden'),false);
 f.el('lb-angle-toggle').onclick();f.flush();assert.equal(f.el('lightbox').classList.contains('controls-hidden'),false);
 f.viewer.close();f.flush();assert.equal(f.el('lightbox').classList.contains('controls-hidden'),false);
});
test('filmstrip is collapsed initially and its toggle updates accessible state',async()=>{
 const f=fixture();assert.equal(f.el('lb-filmstrip').hidden,true);
 f.el('lb-filmstrip-toggle').onclick();assert.equal(f.el('lb-filmstrip').hidden,false);
 assert.equal(f.el('lb-filmstrip-toggle').attributes['aria-expanded'],'true');
 f.el('lb-filmstrip-toggle').onclick();assert.equal(f.el('lb-filmstrip').hidden,true);
});
test('opening focuses the viewer and closing restores its original thumbnail after navigation',async()=>{
 const f=fixture(),invoker=f.el('thumbnail-a');invoker.focus();let p=f.viewer.open({id:'a',title:'A'});f.images[0].onload();await p;
 assert.equal(f.el('lightbox').focused,true);
 p=f.viewer.open({id:'b',title:'B'});f.images[1].onload();await p;f.viewer.close();assert.equal(invoker.focused,true);
});
test('first touch on hidden controls reveals them without dismissing the viewer',async()=>{
 const f=fixture(),p=f.viewer.open({id:'a',title:'A'});f.images[0].onload();await p;f.flush();const stage=f.el('lb-stage');
 stage.fire('pointerdown',{pointerType:'touch',button:0,clientX:200,clientY:200,pointerId:1,target:stage});
 stage.fire('pointerup',{pointerType:'touch',clientX:200,clientY:200,pointerId:1,type:'pointerup'});
 let consumed=false;f.el('lightbox').fire('click',{target:stage,stopPropagation(){consumed=true;}});
 if(!consumed)stage.fire('click',{target:stage});assert.equal(consumed,true);assert.equal(f.viewer.isOpen,true);
});
test('first touch of a side card only wakes controls; a later tap still navigates',async()=>{
 const f=fixture(),p=f.viewer.open({id:'a',title:'A'});f.images[0].onload();await p;
 f.viewer.setNeighbors({next:{id:'b',title:'B',thumbType:'image/png'}});f.flush();
 const card=f.el('lb-card-next'),box=f.el('lightbox');
 box.fire('pointerdown',{pointerType:'touch',type:'pointerdown',target:card});
 let consumed=false;box.fire('click',{target:card,stopPropagation(){consumed=true;}});
 if(!consumed)card.onclick({stopPropagation(){}});
 assert.equal(consumed,true);assert.deepEqual(f.steps,[]);
 box.fire('pointerdown',{pointerType:'touch',type:'pointerdown',target:card});
 consumed=false;box.fire('click',{target:card,stopPropagation(){consumed=true;}});
 if(!consumed)card.onclick({stopPropagation(){}});assert.deepEqual(f.steps,['next']);
});
test('pinch keeps remaining finger drag active even after the released pointer loses capture',async()=>{
 const f=fixture(),p=f.viewer.open({id:'a',title:'A'});f.images[0].onload();await p;const stage=f.el('lb-stage');
 stage.fire('pointerdown',{pointerType:'touch',button:0,clientX:100,clientY:100,pointerId:1,target:stage});
 stage.fire('pointerdown',{pointerType:'touch',button:0,clientX:200,clientY:100,pointerId:2,target:stage,preventDefault(){}});
 stage.fire('pointermove',{clientX:300,clientY:100,pointerId:2,preventDefault(){}});
 assert.equal(f.el('lb-zoom-label').textContent,'38%');
 stage.fire('pointerup',{pointerId:2,type:'pointerup'});
 stage.fire('lostpointercapture',{pointerId:2,type:'lostpointercapture'});
 const before=stage.scrollLeft;stage.fire('pointermove',{clientX:70,clientY:100,pointerId:1});
 assert.equal(stage.scrollLeft,before+30);
 stage.fire('pointerup',{clientX:70,clientY:100,pointerId:1,type:'pointerup'});
});
test('double tap still alternates between actual size and fit after immersive controls are added',async()=>{
 const f=fixture(),p=f.viewer.open({id:'a',title:'A'});f.images[0].onload();await p;const stage=f.el('lb-stage');
 for(let i=0;i<2;i++){stage.fire('pointerdown',{pointerType:'touch',button:0,clientX:100,clientY:100,pointerId:i,target:stage});stage.fire('pointerup',{pointerId:i,clientX:100,clientY:100,type:'pointerup'});}
 assert.equal(f.el('lb-zoom-label').textContent,'100%');
 for(let i=2;i<4;i++){stage.fire('pointerdown',{pointerType:'touch',button:0,clientX:100,clientY:100,pointerId:i,target:stage});stage.fire('pointerup',{pointerId:i,clientX:100,clientY:100,type:'pointerup'});}
 assert.equal(f.el('lb-zoom-label').textContent,'适应');
});

test('double tap opens actual size when a viewport-sized image was reduced to leave room for neighbours',async()=>{
 const f=fixture(),p=f.viewer.open({id:'small',title:'Small'});
 f.images[0].naturalWidth=800;f.images[0].naturalHeight=500;f.images[0].onload();await p;
 f.viewer.setNeighbors({previous:{id:'p',width:800,height:500,thumbType:'image/png'},next:{id:'n',width:800,height:500,thumbType:'image/png'}});
 const stage=f.el('lb-stage');
 for(let i=0;i<2;i++){stage.fire('pointerdown',{pointerType:'mouse',button:0,clientX:100,clientY:100,pointerId:i,target:stage});stage.fire('pointerup',{pointerId:i,clientX:100,clientY:100,type:'pointerup'});}
 assert.equal(f.el('lb-zoom-label').textContent,'100%');
 assert.equal(f.images[0].style.width,'800px');
 for(let i=2;i<4;i++){stage.fire('pointerdown',{pointerType:'mouse',button:0,clientX:100,clientY:100,pointerId:i,target:stage});stage.fire('pointerup',{pointerId:i,clientX:100,clientY:100,type:'pointerup'});}
 assert.equal(f.el('lb-zoom-label').textContent,'适应');
});

test('Tab stays in the viewer and recovers removed or disabled focus, but leaves native dialogs alone',async()=>{
 const f=fixture(),p=f.viewer.open({id:'a',title:'A'});f.images[0].onload();await p;
 f.el('lb-close').focus();f.fireDoc('keydown',{key:'Tab'});assert.equal(f.doc.activeElement.id,'lb-fit');
 f.fireDoc('keydown',{key:'Tab',shiftKey:true});assert.equal(f.doc.activeElement.id,'lb-close');
 f.doc.activeElement=f.body;f.fireDoc('keydown',{key:'Tab'});assert.equal(f.doc.activeElement.id,'lb-fit');
 f.el('lb-fit').disabled=true;f.el('lb-fit').focus();f.fireDoc('keydown',{key:'Tab'});assert.equal(f.doc.activeElement.id,'lb-actual');
 f.el('delete-dialog').open=true;f.el('delete-dialog').focus();f.fireDoc('keydown',{key:'Tab'});assert.equal(f.doc.activeElement.id,'delete-dialog');
});
test('active touch pointers prevent idle hiding until release',async()=>{
 const f=fixture(),p=f.viewer.open({id:'a',title:'A'});f.images[0].onload();await p;const stage=f.el('lb-stage');
 stage.fire('pointerdown',{pointerType:'touch',button:0,clientX:100,clientY:100,pointerId:1,target:stage});
 f.flush();assert.equal(f.el('lightbox').classList.contains('controls-hidden'),false);
 stage.fire('pointercancel',{pointerId:1});f.flush();assert.equal(f.el('lightbox').classList.contains('controls-hidden'),true);
});
test('swipe beginning with hidden controls still navigates and consumes its synthetic click',async()=>{
 const f=fixture(),p=f.viewer.open({id:'a',title:'A'});f.images[0].onload();await p;f.flush();const stage=f.el('lb-stage'),box=f.el('lightbox');
 const down={pointerType:'touch',button:0,clientX:200,clientY:100,pointerId:1,target:stage};box.fire('pointerdown',down);stage.fire('pointerdown',down);
 stage.fire('pointermove',{clientX:100,clientY:100,pointerId:1});stage.fire('pointerup',{clientX:100,clientY:100,pointerId:1});
 assert.deepEqual(f.steps,['next']);let consumed=false;box.fire('click',{target:stage,stopPropagation(){consumed=true;}});assert.equal(consumed,true);assert.equal(f.viewer.isOpen,true);
});

test('side-card geometry receives each neighbour dimensions instead of copying the current ratio',async()=>{
 const f=fixture(),p=f.viewer.open({id:'a',title:'A'});f.images[0].onload();await p;
 f.viewer.setNeighbors({previous:{id:'p',title:'P',width:800,height:2000,thumbType:'image/png'},next:{id:'n',title:'N',width:1200,height:100,thumbType:'image/png'}});
 const options=f.geometryCalls.at(-1);assert.equal(options.previous.width,800);assert.equal(options.previous.height,2000);assert.equal(options.next.width,1200);
});

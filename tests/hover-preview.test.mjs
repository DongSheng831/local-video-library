import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

function fixture({hoverNone=false,noPointer=false}={}){
 const listeners={},docListeners={},timers=new Map(),videos=[],grids=[];let n=0,selecting=false,dialog=false,previewThumb=null;
 const thumb=(id,rect={left:500,right:820,width:320,top:220,height:180})=>({dataset:{play:id,previewable:'true',ratio:'1.7777777777777777'},isConnected:true,rect,clientWidth:320,clientHeight:180,style:{},classes:new Set(),getBoundingClientRect(){return this.rect;},contains(node){return node===this;},closest(selector){return selector==='.video-card'?{dataset:{ratio:this.dataset.ratio}}:null;},classList:{add(c){this.owner.classes.add(c);},remove(c){this.owner.classes.delete(c);}},prepend(v){this.child=v;},append(v){this.child=v;}});
 const a=thumb('a'),b=thumb('b');a.classList.owner=a;b.classList.owner=b;
 const container={bounds:{left:0,right:1200},addEventListener(name,fn){(listeners[name]??=[]).push(fn);},getBoundingClientRect(){return this.bounds;}};
 const makeElement=tag=>{
  if(tag==='div'){const g={className:'',children:[],removed:false,style:{values:{},setProperty(n,v){this.values[n]=v;}},setAttribute(){},append(v){this.children.push(v);},remove(){this.removed=true;},closest(selector){if(selector==='.thumbnail')return previewThumb;return selector==='.video-card'&&previewThumb?{dataset:{ratio:previewThumb.dataset.ratio}}:null;}};grids.push(g);return g;}
  const v={currentTime:0,duration:20,paused:true,plays:0,videoWidth:0,videoHeight:0,style:{},classList:{},attrs:{},setAttribute(name,value){this.attrs[name]=String(value);},removeAttribute(name){if(name==='src')this.src='';},load(){},pause(){this.paused=true;},play(){this.paused=false;this.plays++;return this.rejectLater?new Promise((_,reject)=>{this.reject=reject;}):Promise.resolve();}};videos.push(v);return v;};
 const source=readFileSync(new URL('../public/player.js',import.meta.url),'utf8').replace(/^import .*;\s*$/gm,'').replace(/export function /g,'function ');
 // 时钟可推进：防抖与「刚打开不算点外面」都依赖时间
 let fakeNow=1_000_000;
 const context={Date:{now:()=>fakeNow},document:{createElement:makeElement,querySelector:()=>dialog?{}:null,addEventListener(name,fn){(docListeners[name]??=[]).push(fn);}},window:{innerHeight:900,innerWidth:390,scrollY:0,PointerEvent:noPointer?undefined:function PointerEvent(){},addEventListener(name,fn){(listeners["window:"+name]??=[]).push(fn);}},matchMedia:()=>({matches:hoverNone}),setTimeout(fn){const id=++n;timers.set(id,fn);return id;},clearTimeout:id=>timers.delete(id)};
 runInNewContext(source+'\nthis.attach=attachPreviews;this.stop=stopPreview;',context);context.attach(container,()=>selecting);
 // 只跑最早注册的那个定时器
 const fireNext=()=>{const first=[...timers.keys()].sort((x,y)=>x-y)[0];if(first===undefined)return false;const fn=timers.get(first);timers.delete(first);fn();return true;};
 // 同名事件可能有多个监听器（例如滚动既有「收起预览」又有「重新定位」），必须全部触发
 const dispatch=(name,event)=>{(listeners[name]??[]).forEach(fn=>fn(event));};
 // 模拟点击封面上的「预览」按钮
 const clickPreview=t=>{
  previewThumb=t;
  const button={attrs:{},closest(sel){return sel==='.thumbnail'?t:null;},setAttribute(n,v){this.attrs[n]=String(v);}};
  let stopped=false,prevented=false;
  dispatch('click',{target:{closest:sel=>sel==='.card-preview'?button:null},stopImmediatePropagation(){stopped=true;},preventDefault(){prevented=true;}});
  return {button,stopped,prevented};
 };
 // 模拟点击按钮以外的地方
 const clickOutside=()=>{
  let stopped=false;
  for(const fn of docListeners.click??[])fn({target:{closest:()=>null},preventDefault(){},stopPropagation(){stopped=true;}});
  return {stopped};
 };
 return {a,b,thumb,videos,grids,timers,container,document:context.document,window:context.window,advance(ms){fakeNow+=ms;},enter(t=a,type='mouse'){previewThumb=t;dispatch('pointerover',{target:{closest:()=>t},relatedTarget:null,pointerType:type});},leave(t=a,type='mouse'){dispatch('pointerout',{target:{closest:()=>t},relatedTarget:null,pointerType:type});},fire(){for(const [id,fn]of [...timers]){timers.delete(id);fn();}},fireNext,resize(){dispatch('window:resize',{});},scroll(y){if(y!==undefined)context.window.scrollY=y;dispatch('window:scroll',{});},stop:context.stop,setSelecting(){selecting=true;},setDialog(){dialog=true;},clickPreview,clickOutside,docListeners};
}
test('mouse hover opens a 2x2 muted preview playing 15-second segments',async()=>{
 const f=fixture({hoverNone:true});f.enter();f.fire();assert.equal(f.videos.length,4);assert.equal(f.grids.length,1);assert.equal(f.grids[0].className,'preview-grid');assert.equal(f.grids[0].children.length,4);
 for(const v of f.videos){assert.equal(v.muted,true);assert.equal(v.playsInline,true);}assert.ok(f.a.classes.has('is-previewing'));
 const first=f.videos[0];first.onloadedmetadata();await Promise.resolve();assert.equal(first.paused,false);assert.equal(first.currentTime,0);
 const last=f.videos[3];last.onloadedmetadata();last.onseeked();await Promise.resolve();assert.equal(last.paused,false);assert.equal(last.currentTime,5);
 first.currentTime=15.1;first.ontimeupdate();assert.equal(first.currentTime,0);
 last.currentTime=20;last.ontimeupdate();assert.equal(last.currentTime,5);
 f.leave();for(const v of f.videos){assert.equal(v.paused,true);assert.equal(v.src,'');}assert.equal(f.grids[0].removed,true);assert.equal(f.a.classes.has('is-previewing'),false);assert.equal(f.a.style.transformOrigin,'');
});
test('预览会整体放大，靠边的卡片向内展开以免被裁掉',()=>{
 const f=fixture();
 const left=f.thumb('l',{left:0,right:320,width:320,top:220,height:180}),right=f.thumb('r',{left:880,right:1200,width:320,top:220,height:180});
 left.classList.owner=left;right.classList.owner=right;
 f.enter();f.fire();assert.equal(f.grids[0].style.values['--preview-left'],'-128px','居中的预览从中心展开');
 f.stop();
 f.enter(left);f.fire();assert.equal(f.grids[1].style.values['--preview-left'],'0px','靠左的预览向内展开');
 f.stop();
 f.enter(right);f.fire();assert.equal(f.grids[2].style.values['--preview-left'],'-256px','靠右的预览向内展开');
 f.stop();
 assert.equal(right.style.transformOrigin,'','停止后清除缩放原点');
});

test('预览在解码前按卡片比例兜底，解码后切换为真实比例',()=>{
 const f=fixture();
 f.a.dataset.ratio='1.3333333333333333';
 f.enter(f.a);f.fire();
 const grid=f.grids[0];
 assert.equal(grid.style.values['--preview-ratio'],'1.3333333333333333','应按卡片比例兜底');
 // 解码出真实尺寸后，改按视频自身比例
 const first=f.videos[0];
 first.videoWidth=1080;first.videoHeight=1920;first.onloadedmetadata();
 assert.equal(grid.style.values['--preview-ratio'],String(1080/1920),'解码后应按视频比例');
 f.stop();
});
test('moving away before delay never loads a video, and touch or unavailable cards never preview',()=>{
 const f=fixture();f.enter();f.leave();f.fire();assert.equal(f.videos.length,0);f.enter(f.a,'touch');f.fire();assert.equal(f.videos.length,0);f.a.dataset.previewable='false';f.enter();f.fire();assert.equal(f.videos.length,0);
});
// 竖屏视频曾经被塞进卡片的 16:9 里：四个格子都是横向的，画面只能居中留黑边，看起来松散。
// 现在预览区按视频自身宽高比排布，metadata 就绪时就地修正。
test('竖屏视频的预览格子按视频比例变成竖格',async()=>{
 const f=fixture({hoverNone:true});f.enter();f.fire();
 const grid=f.grids[0],first=f.videos[0];
 first.videoWidth=1080;first.videoHeight=1920;first.onloadedmetadata();
 await Promise.resolve();
 assert.equal(grid.style.values['--preview-ratio'],String(1080/1920),'应按竖屏比例设置预览区');
 // 形状由预览区决定；格子内的 video 不能再各自设比例，否则会与容器冲突而留黑边
 for(const v of f.videos)assert.equal(v.style.aspectRatio,undefined,'格子内不应各自设比例');
 f.stop();
});
test('横屏视频的预览格子按视频比例变成横格',async()=>{
 const f=fixture({hoverNone:true});f.enter();f.fire();
 const grid=f.grids[0],first=f.videos[0];
 first.videoWidth=1920;first.videoHeight=1080;first.onloadedmetadata();
 await Promise.resolve();
 assert.equal(grid.style.values['--preview-ratio'],String(1920/1080),'应按横屏比例设置预览区');
 for(const v of f.videos)assert.equal(v.style.aspectRatio,undefined);
 f.stop();
});
test('拿不到视频尺寸时退回卡片比例，不会算出非法比例',async()=>{
 const f=fixture({hoverNone:true});f.enter();f.fire();
 const grid=f.grids[0],first=f.videos[0];
 // videoWidth/videoHeight 仍为 0（解码失败或尚未就绪）时，用卡片比例兜底
 first.onloadedmetadata();
 await Promise.resolve();
 assert.equal(grid.style.values['--preview-ratio'],'1.7777777777777777','应退回卡片的 data-ratio');
 assert.ok(!/NaN|Infinity|undefined/.test(String(grid.style.values['--preview-ratio'])),'不应写入非法比例');
 for(const v of f.videos)assert.equal(v.style.aspectRatio,undefined,'格子内不应各自设比例');
 f.stop();
});
test('a rejected old play request cannot stop the newly hovered preview',async()=>{
 const f=fixture();f.enter();f.fire();const old=f.videos[0];old.rejectLater=true;old.onloadedmetadata();
 f.enter(f.b);f.fire();const current=f.videos[4];current.onloadedmetadata();old.reject(new Error('old request interrupted'));await Promise.resolve();await Promise.resolve();
 assert.equal(current.paused,false);assert.equal(f.grids[1].removed,false);assert.equal(f.b.classes.has('is-previewing'),true);f.stop();
});
test('selection and dialogs appearing during the hover delay prevent preview playback',()=>{
 for(const block of ['setSelecting','setDialog']){const f=fixture();f.enter();f[block]();f.fire();assert.equal(f.videos.length,0);}
});


test('预览按卡片尺寸放大，横竖屏一致（都夹在可视区域内）',()=>{
 const f=fixture();f.enter();f.fire();const grid=f.grids[0],video=f.videos[0];
 // 卡片 320x180：放大 1.8 倍后 = 576x324
 video.videoWidth=1080;video.videoHeight=1920;video.onloadedmetadata();
 assert.equal(grid.style.values['--preview-width'],'576px');
 assert.equal(grid.style.values['--preview-height'],'324px');
 // 换成横屏画面：尺寸仍按卡片决定，比例变量跟随画面
 video.videoWidth=1920;video.videoHeight=1080;video.onloadedmetadata();
 assert.equal(grid.style.values['--preview-ratio'],String(1920/1080));
 assert.equal(grid.style.values['--preview-width'],'576px');
 assert.equal(grid.style.values['--preview-height'],'324px');
 // 卡片变小后同步变小
 f.a.clientWidth=200;f.a.clientHeight=200;f.resize();
 assert.equal(grid.style.values['--preview-width'],'360px');
 assert.equal(grid.style.values['--preview-height'],'360px');
 f.stop();f.resize();assert.equal(grid.removed,true);
});

test('各种卡片都按自身尺寸放大，且明显大于卡片',()=>{
 for(const [cardW,cardH] of [[320,180],[320,568],[200,200]]){
  const f=fixture();f.a.clientWidth=cardW;f.a.clientHeight=cardH;f.a.dataset.ratio=String(cardW/cardH);f.enter();f.fire();
  const v=f.videos[0];v.videoWidth=1080;v.videoHeight=1920;v.onloadedmetadata();
  const style=f.grids[0].style.values;
  const w=parseFloat(style['--preview-width']),h=parseFloat(style['--preview-height']);
  const grow=Math.min(1.8,(900-24)/Math.max(cardW,cardH));
  assert.ok(Math.abs(w-cardW*grow)<0.6,'宽应为卡片宽×'+grow.toFixed(3)+'='+(cardW*grow).toFixed(1)+'，实际 '+w);
  assert.ok(Math.abs(h-cardH*grow)<0.6,'高应为卡片高×'+grow.toFixed(3)+'='+(cardH*grow).toFixed(1)+'，实际 '+h);
  assert.ok(w>cardW*1.2&&h>cardH*1.2,'预览应明显大于卡片（'+w+'x'+h+' vs '+cardW+'x'+cardH+'）');
  f.stop();
 }
});

test('预览不超出可视区域，也不超出视口高度',()=>{
 const f=fixture();f.window.innerHeight=400;f.a.rect.top=360;f.a.clientWidth=320;f.a.clientHeight=180;f.enter();f.fire();
 const v=f.videos[0];v.videoWidth=1920;v.videoHeight=1080;v.onloadedmetadata();const style=f.grids[0].style.values;
 assert.equal(style['--preview-width'],'376px','宽度应受视口高度限制');
 assert.equal(style['--preview-height'],'211.5px');
 const top=f.a.rect.top+parseFloat(style['--preview-top']);assert.ok(top>=12&&top+211.5<=388);
 f.stop();
});

test('可视区域很窄时预览被夹在容器内',()=>{
 const f=fixture();f.container.bounds={left:0,right:320};f.a.clientWidth=320;f.a.clientHeight=180;f.a.rect.left=0;f.enter();f.fire();
 assert.equal(f.grids[0].style.values['--preview-width'],'320px');f.stop();
});

test('滚动时同一个正在播放的竖屏预览只是重新摆放位置',()=>{
 const f=fixture();f.window.innerHeight=720;f.a.clientWidth=320;f.a.clientHeight=568;f.a.rect.top=253;f.enter();f.fire();
 const video=f.videos[0],grid=f.grids[0];video.videoWidth=1080;video.videoHeight=1920;video.onloadedmetadata();
 const w=grid.style.values['--preview-width'],h=grid.style.values['--preview-height'];
 f.a.rect.top=-160;f.scroll();
 assert.equal(f.a.rect.top+parseFloat(grid.style.values['--preview-top']),12,'滚动后应贴在视口上边距');
 assert.equal(grid.style.values['--preview-width'],w,'滚动不应改变尺寸');
 assert.equal(grid.style.values['--preview-height'],h);
 assert.equal(f.grids.length,1);assert.equal(video.paused,false);
 f.stop();const before={...grid.style.values};f.a.rect.top=-200;f.scroll();assert.deepEqual(grid.style.values,before);
});

// ---- 手机端：封面上的「预览」按钮 ----
// 长按会和手机系统手势抢（浏览器/系统先弹自己的菜单），所以改成一个明确的按钮。

test('手机上点预览按钮出现 2×2 静音预览',async()=>{
 const f=fixture({hoverNone:true});
 const {button,stopped,prevented}=f.clickPreview(f.a);
 assert.equal(f.videos.length,4,'点按钮应出现 4 格预览');
 assert.equal(f.grids.length,1);
 assert.equal(f.grids[0].className,'preview-grid');
 for(const v of f.videos){assert.equal(v.muted,true,'预览必须静音');assert.equal(v.playsInline,true);}
 assert.ok(f.a.classes.has('is-previewing'));
 assert.equal(button.attrs['aria-pressed'],'true','按钮应显示为已选中');
 assert.equal(stopped,true,'这次点击不能冒泡到卡片，否则会顺带打开播放器');
 assert.equal(prevented,true);

 const first=f.videos[0];first.onloadedmetadata();await Promise.resolve();
 assert.equal(first.paused,false);
 const last=f.videos[3];last.onloadedmetadata();last.onseeked();await Promise.resolve();
 assert.equal(last.currentTime,5,'第 4 格应定位到该分段起点');
 f.stop();
});

test('再点一次预览按钮收起预览',()=>{
 const f=fixture({hoverNone:true});
 f.clickPreview(f.a);
 assert.equal(f.grids.length,1);
 f.advance(600);            // 超过 400ms 防抖窗口，才算「再点一次」
 f.clickPreview(f.a);
 assert.equal(f.grids[0].removed,true,'再次点击应移除预览');
 assert.equal(f.a.classes.has('is-previewing'),false);
 for(const v of f.videos)assert.equal(v.paused,true);
});

test('点预览以外的地方或滚动时收起预览',()=>{
 const outside=fixture({hoverNone:true});
 outside.clickPreview(outside.a);
 assert.equal(outside.grids.length,1);
 outside.advance(600);      // 打开预览的那一下不算「点外面」
 outside.clickOutside();
 assert.equal(outside.grids[0].removed,true,'点空白处应收起');

 const scrolled=fixture({hoverNone:true});
 scrolled.clickPreview(scrolled.a);
 assert.equal(scrolled.grids.length,1);
 scrolled.advance(600);
 scrolled.scroll(120);            // 确实滚动了 120px
 assert.equal(scrolled.grids[0].removed,true,'滚动时应收起');
});

test('地址栏收起这类「没真滚动」的 scroll 不能关掉预览',()=>{
 // 手机上地址栏收起/展开、以及浮层引起布局微调都会派发 scroll，
 // 一有 scroll 就收起会让预览「闪一下」就没了。
 const f=fixture({hoverNone:true});
 f.window.scrollY=300;
 f.clickPreview(f.a);
 assert.equal(f.grids.length,1);

 f.scroll(301);                 // 只差 1px，属于抖动
 assert.equal(f.grids[0].removed,false,'微小滚动不应收起');
 f.scroll(300);                 // 没有变化
 assert.equal(f.grids[0].removed,false);

 f.advance(600);
 f.scroll(360);                 // 真的滚了 60px
 assert.equal(f.grids[0].removed,true,'真实滚动才收起');
});

test('刚打开 300ms 内的滚动事件不算用户滚动',()=>{
 const f=fixture({hoverNone:true});
 f.clickPreview(f.a);
 f.scroll(200);                 // 立刻派发的 scroll（尚未过宽限期）
 assert.equal(f.grids[0].removed,false,'宽限期内不应收起');
 f.advance(400);
 f.scroll(240);
 assert.equal(f.grids[0].removed,true);
});

test('切换不同卡片的预览按钮时，只保留一个预览',()=>{
 const f=fixture({hoverNone:true});
 f.clickPreview(f.a);
 f.advance(600);
 f.clickPreview(f.b);
 assert.equal(f.grids.length,2,'第二个卡片会新建一个预览区');
 assert.equal(f.grids[0].removed,true,'第一个预览应被移除');
 assert.equal(f.a.classes.has('is-previewing'),false);
 assert.ok(f.b.classes.has('is-previewing'));
 f.stop();
});

test('触摸抬起派发的 pointerout 不能关掉按钮预览',()=>{
 // 曾经的 bug：pointerout 是鼠标语义，但触摸抬手时浏览器也会派发它（relatedTarget 为 null），
 // 结果每次点按钮预览都被立刻关掉，下一次点击又当成「新开」，永远收不起来。
 const f=fixture({hoverNone:true});
 f.clickPreview(f.a);
 assert.equal(f.grids.length,1);
 f.leave(f.a,'touch');
 assert.equal(f.grids[0].removed,false,'触摸 pointerout 不应关掉预览');
 assert.equal(f.grids.length,1);

 // 鼠标离开仍然要停（桌面悬停语义不能坏）
 const g=fixture();
 g.enter(g.a);g.fire();
 assert.equal(g.grids.length,1);
 g.leave(g.a,'mouse');
 assert.equal(g.grids[0].removed,true,'鼠标离开应停止悬停预览');
});

test('一次点击被浏览器派发成两次 click 时，预览不会被自己关掉',()=>{
 // 真机上「点了只闪一下」的原因之一：某些内核一次点击派发两次 click，
 // 第二次把刚打开的预览当成「再点一次」关掉。防抖后应该只开一次且保持打开。
 const f=fixture({hoverNone:true});
 f.clickPreview(f.a);
 f.clickPreview(f.a);          // 同一次手势的重复 click，间隔 <400ms
 assert.equal(f.grids.length,1,'只能有一个预览区');
 assert.equal(f.grids[0].removed,false,'重复 click 不能把预览关掉');
 assert.ok(f.a.classes.has('is-previewing'));
});

test('打开预览的那次点击冒泡到 document 时，不能被当成「点外面」',()=>{
 // 「闪一下」的另一种成因：打开预览的 click 继续冒泡到 document 的收起逻辑。
 const f=fixture({hoverNone:true});
 f.clickPreview(f.a);
 f.clickOutside();             // 紧接着的同一次点击冒泡
 assert.equal(f.grids[0].removed,false,'刚打开的预览不能被自己那一下关掉');
 // 过了防抖窗口后，点外面才应该收起
 f.advance(600);
 f.clickOutside();
 assert.equal(f.grids[0].removed,true);
});

test('单个格子失败不整体关闭，四格全失败才收起',()=>{
 const f=fixture({hoverNone:true});
 f.clickPreview(f.a);
 assert.equal(f.grids.length,1);
 f.videos[0].onerror();
 assert.equal(f.grids[0].removed,false,'一格失败不应让整个预览消失');
 f.videos[1].onerror();f.videos[2].onerror();
 assert.equal(f.grids[0].removed,false,'三格失败仍不收起');
 f.videos[3].onerror();
 assert.equal(f.grids[0].removed,true,'四格全失败才收起（这段视频确实放不了）');
});

test('选择模式下点预览按钮不响应',()=>{
 const f=fixture({hoverNone:true});
 f.setSelecting();
 f.clickPreview(f.a);
 assert.equal(f.videos.length,0);
});

test('不可预览的卡片点了也不出预览',()=>{
 const f=fixture({hoverNone:true});
 f.a.dataset.previewable='false';
 f.clickPreview(f.a);
 assert.equal(f.videos.length,0);
});

// ---- 手机端预览尺寸：桌面那套「放大 1.8 倍」在手机上不适用 ----
// 手机卡片本来就占满屏宽，照搬桌面规则会得到「预览和卡片一样大」甚至「比卡片更小」。

function mobileCard(f,{width=348,height=196,left=21,top=400}={}){
 const t=f.thumb('m',{left,right:left+width,width,top,height});
 t.clientWidth=width;t.clientHeight=height;t.classList.owner=t;
 return t;
}
function previewBox(f){
 const style=f.grids[0].style.values;
 return {w:parseFloat(style['--preview-width']),h:parseFloat(style['--preview-height']),left:parseFloat(style['--preview-left']),top:parseFloat(style['--preview-top'])};
}

test('手机预览按钮：竖屏视频的预览变成高格，并完整留在屏幕内',async()=>{
 const f=fixture({hoverNone:true});
 f.window.innerWidth=390;f.window.innerHeight=844;
 const t=mobileCard(f);
 f.clickPreview(t);
 const v=f.videos[0];v.videoWidth=1080;v.videoHeight=1920;v.onloadedmetadata();
 await Promise.resolve();

 const box=previewBox(f);
 assert.ok(Math.abs(box.w-366)<1,`宽度应为屏宽减边距（366），实际 ${box.w}`);
 assert.ok(Math.abs(box.h-651)<2,`高度应按竖屏比例展开（约 651），实际 ${box.h}`);
 const screenTop=t.rect.top+box.top;
 assert.ok(screenTop>=11.5,`预览顶部不能超出屏幕，实际 ${screenTop}`);
 assert.ok(screenTop+box.h<=844-11.5,`预览底部不能超出屏幕，实际 ${screenTop+box.h}`);
 f.stop();
});

test('手机预览按钮：横屏视频的预览至少不比卡片小',async()=>{
 const f=fixture({hoverNone:true});
 f.window.innerWidth=390;f.window.innerHeight=844;
 const t=mobileCard(f);
 f.clickPreview(t);
 const v=f.videos[0];v.videoWidth=1920;v.videoHeight=1080;v.onloadedmetadata();
 await Promise.resolve();

 const box=previewBox(f);
 assert.ok(box.w>=348,`预览不应比卡片窄（桌面规则会得到 1.01 倍），实际 ${box.w}`);
 assert.ok(Math.abs(box.w-366)<1,'应放大到屏宽减边距');
 const screenTop=t.rect.top+box.top;
 assert.ok(screenTop+box.h<=844-11.5,'预览底部不能超出屏幕');
 f.stop();
});

test('横屏手机上点预览按钮：预览按屏幕高度铺开，不再被压得比卡片小',async()=>{
 const f=fixture({hoverNone:true});
 f.window.innerWidth=844;f.window.innerHeight=390;
 // 横屏时卡片很宽（581×327），桌面规则会算出 0.63 倍
 const t=mobileCard(f,{width:581,height:327,left:60,top:40});
 f.clickPreview(t);
 const v=f.videos[0];v.videoWidth=1920;v.videoHeight=1080;v.onloadedmetadata();
 await Promise.resolve();

 const box=previewBox(f);
 assert.ok(box.h<=390-24+0.5,`高度不能超出屏幕（留 12px 边距），实际 ${box.h}`);
 assert.ok(box.w>=581,`宽度不应小于卡片，实际 ${box.w}`);
 const screenTop=t.rect.top+box.top;
 assert.ok(screenTop>=11.5&&screenTop+box.h<=390-11.5,'必须完整留在屏幕内');
 f.stop();
});

// ---- 手机上必须「不等 metadata 就起播」----
// 真机浏览器常把 preload 降级成 none（省流量/低电量模式），metadata 迟迟不来。
// 如果等 loadedmetadata 才 play()，预览就会一直停在第一帧不懂——这正是「手机预览不动」的原因。

test('手机预览按钮：不等 metadata 就调用 play()，并带上 autoplay 相关属性',()=>{
 const f=fixture({hoverNone:true});
 f.clickPreview(f.a);
 assert.equal(f.videos.length,4);
 for(const v of f.videos){
  assert.equal(v.plays>=1,true,'创建后应立即 play()，不能等 metadata');
  assert.equal(v.preload,'auto','手机端要主动拉数据，不能只取 metadata');
  assert.equal(v.attrs.muted,'','iOS 只认 muted 属性');
  assert.equal(v.attrs.playsinline,'','必须内联播放，否则会被全屏接管');
  assert.equal(v.attrs['webkit-playsinline'],'');
 }
 // metadata 之后仍然要定位到各自的 15 秒分段
 const last=f.videos[3];last.onloadedmetadata();last.onseeked();
 assert.equal(last.currentTime,5,'第 4 格应定位到该分段起点');
 f.stop();
});

test('桌面悬停保持原顺序：metadata 之后才开始播放',()=>{
 const f=fixture();
 f.enter();f.fire();
 assert.equal(f.videos.length,4);
 for(const v of f.videos)assert.equal(v.plays,0,'桌面端不应在 metadata 之前播放（改动只针对手机）');
 assert.equal(f.videos[0].preload,'metadata','桌面端仍只预取 metadata');
 f.stop();
});

test('手机上任何比例都不超出屏幕四边',async()=>{ for(const [w,h] of [[1920,1080],[1080,1920],[1000,1000],[3000,500],[500,3000]]){
  const f=fixture({hoverNone:true});
  f.window.innerWidth=390;f.window.innerHeight=844;
  const t=mobileCard(f,{left:21,top:780});   // 卡片贴近屏幕底部，最容易越界
  f.clickPreview(t);
  const v=f.videos[0];v.videoWidth=w;v.videoHeight=h;v.onloadedmetadata();
  await Promise.resolve();

  const box=previewBox(f);
  const screenLeft=t.rect.left+box.left, screenTop=t.rect.top+box.top;
  assert.ok(screenLeft>=-0.5,`${w}x${h} 左边界越界 ${screenLeft}`);
  assert.ok(screenLeft+box.w<=390+0.5,`${w}x${h} 右边界越界 ${screenLeft+box.w}`);
  assert.ok(screenTop>=-0.5,`${w}x${h} 上边界越界 ${screenTop}`);
  assert.ok(screenTop+box.h<=844+0.5,`${w}x${h} 下边界越界 ${screenTop+box.h}`);
  f.stop();
 }
});


test('桌面悬停使用独立 ?preview=0..3 地址避免同 URL 缓存锁，且 metadata 后才升级 preload 并触发 onOpen',()=>{
 const f=fixture();
 f.enter();f.fire();
 assert.deepEqual(f.videos.map(v=>v.src),['/media/a?preview=0','/media/a?preview=1','/media/a?preview=2','/media/a?preview=3']);
 assert.equal(f.videos[0].preload,'metadata');
 assert.equal(f.videos[0].plays,0);
 f.videos[0].onloadedmetadata();
 assert.equal(f.videos[0].preload,'auto');
 assert.equal(f.videos[0].plays,1);
 f.stop();
});

test('同一卡片重复派发 pointerover 不销毁重建预览（防止闪烁）',()=>{
 const f=fixture();
 f.enter(f.a);f.fire();
 assert.equal(f.grids.length,1);
 assert.equal(f.grids[0].removed,false);
 f.enter(f.a);f.fire();
 assert.equal(f.grids.length,1,'已预览卡片再次 pointerover 不应重建预览');
 assert.equal(f.grids[0].removed,false);
 f.stop();
});

test('styles.css 移除第 3 行起 content-visibility 裁剪，悬停预览不隐藏命中区且不位移',()=>{
 const styles=readFileSync(new URL('../public/styles.css',import.meta.url),'utf8');
 assert.doesNotMatch(styles,/\.video-grid\s+\.thumb-row:nth-child\(n\+3\)\s*\{[^}]*content-visibility:\s*auto/);
 assert.match(styles,/\.thumbnail\.is-previewing>:not\(\.preview-grid\)\{opacity:0\}/);
 assert.match(styles,/\.video-grid\s+\.thumb-row:has\(\.thumbnail\.is-previewing,\.card-menu\)\{position:relative;z-index:6\}/);
 assert.match(styles,/\.video-grid\s+\.thumbnail\.is-previewing\{[^}]*transition:none/);
});

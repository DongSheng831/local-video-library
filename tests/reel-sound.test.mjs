// 刷视频必须有声音：默认开着，可手动静音并被记住。
// 这个用例在假 DOM 里真正执行 reel.js 的 setupReel，直接检查 <video> 的 muted 状态与开关行为；
// 列表页悬停预览的静音属于另一个模块（hover-preview.test.mjs），不受这里影响。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

// 开始标签：属性可能带引号（aria-label="…"）、不带引号（tabindex=0）或只是布尔属性（loop），
// 属性值里还可能出现 > 之类的字符，所以按「引号内外」分开取。
const TAG=/<([a-zA-Z]+)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
const ATTRIBUTE=/ ([a-zA-Z-]+)(?:="([^"]*)")?/g;

function makeClassList(node){
  const tokens=new Set();
  // 直接写 _className，不走 setter，否则 setter/classList 会互相调用死循环
  const sync=()=>{node._className=[...tokens].join(' ');};
  return {
    tokens,
    add(...names){names.forEach(name=>name&&tokens.add(name));sync();},
    remove(...names){names.forEach(name=>tokens.delete(name));sync();},
    contains(name){return tokens.has(name);},
    toggle(name,force){const on=force===undefined?!tokens.has(name):Boolean(force);if(on)tokens.add(name);else tokens.delete(name);sync();return on;}
  };
}

class Element{
  constructor(tag='div'){
    this.tagName=String(tag).toUpperCase();this.children=[];this.parent=null;
    this.attributes={};this.dataset={};this.style={setProperty(key,value){this[key]=value;},removeProperty(key){delete this[key];}};this.listeners=new Map();
    this.classList=makeClassList(this);
    this.className='';
    this._text='';this._html='';this.value='';this.open=false;
  }
  // 真实浏览器里 className 与 classList 是同一份数据；reel.js 两种写法都用，
  // 所以这里也要双向同步（选择器匹配读的是 classList）。
  set className(value){
    this.classList.tokens.clear();
    String(value??'').split(/\s+/).filter(Boolean).forEach(token=>this.classList.tokens.add(token));
    this._className=[...this.classList.tokens].join(' ');
  }
  get className(){return this._className;}
  set textContent(value){this._text=String(value??'');}
  get textContent(){return this._text;}
  set innerHTML(markup){
    this._html=String(markup??'');
    this.children=[];
    const pattern=new RegExp(TAG.source,'g');
    let match;
    while((match=pattern.exec(this._html))){
      const node=createNode(match[1],this.ownerDocument);
      const attribute=new RegExp(ATTRIBUTE.source,'g');
      let found;
      while((found=attribute.exec(match[2]))){
        node.setAttribute(found[1],found[2]??'');
      }
      node.parent=this;
      this.children.push(node);
    }
  }
  get innerHTML(){return this._html;}
  setAttribute(name,value=''){
    this.attributes[name]=String(value);
    // class 属性要同步进 classList，否则 querySelector('.reel-close') 取不到节点
    if(name==='class'){
      this.classList.tokens.clear();
      String(value).split(/\s+/).filter(Boolean).forEach(token=>this.classList.add(token));
    }
  }
  getAttribute(name){return name in this.attributes?this.attributes[name]:null;}
  removeAttribute(name){delete this.attributes[name];}
  append(...nodes){for(const node of nodes){node.parent=this;this.children.push(node);}}
  replaceChildren(...nodes){this.children=[];this._html='';this.append(...nodes);}
  remove(){if(this.parent)this.parent.children=this.parent.children.filter(x=>x!==this);this.parent=null;}
  addEventListener(type,handler){
    if(!this.listeners.has(type))this.listeners.set(type,[]);
    this.listeners.get(type).push(handler);
  }
  removeEventListener(type,handler){this.listeners.set(type,(this.listeners.get(type)??[]).filter(fn=>fn!==handler));}
  async fire(type,event={}){
    for(const handler of [...this.listeners.get(type)??[]])await handler({type,target:this,preventDefault(){},stopPropagation(){},...event});
  }
  matches(selector){
    if(selector.startsWith('#'))return this.attributes.id===selector.slice(1);
    if(selector.startsWith('.'))return this.classList.contains(selector.slice(1));
    return this.tagName===selector.toUpperCase();
  }
  closest(selector){let node=this;while(node){if(node.matches(selector))return node;node=node.parent;}return null;}
  descendants(){return this.children.flatMap(child=>[child,...child.descendants()]);}
  querySelectorAll(selector){return this.descendants().filter(node=>node.matches(selector));}
  querySelector(selector){
    // reel.js 用了 '.reel-progress>span' 这种子选择器，假 DOM 不实现组合选择器，
    // 只在解析出的子节点里找第一个后代即可（这里只有一层 span）。
    if(selector.includes('>'))return this.descendants().find(node=>node.tagName==='SPAN')??new Element('span');
    return this.querySelectorAll(selector)[0]??null;
  }
  getBoundingClientRect(){return {left:0,top:0,right:0,bottom:0,width:0,height:0};}
  focus(){if(this.ownerDocument)this.ownerDocument.activeElement=this;}
  contains(node){return node===this||this.descendants().includes(node);}
  scrollIntoView(options){this.scrolled=options;}
  showModal(){this.open=true;}
  close(){this.open=false;this.fire('close');}
  setPointerCapture(){}
}

function createNode(tag,document){
  const node=tag.toLowerCase()==='video'?new FakeVideo():new Element(tag);
  node.ownerDocument=document;
  return node;
}

// 视频元素：记录 muted，并能模拟浏览器的自动播放策略——
// 在「没有用户手势」时拒绝带声音播放；一次用户手势（点开关）之后放行。
class FakeVideo extends Element{
  constructor(){
    super('video');
    this.muted=false;this.defaultMuted=false;this.paused=true;this.playbackRate=1;
    this.currentTime=0;this.duration=10;this.ended=false;this.readyState=4;
    this.blockUnmuted=false;this.loadedFrom='';
  }
  play(){
    if(!this.muted&&this.blockUnmuted)return Promise.reject(Object.assign(new Error('blocked'),{name:'NotAllowedError'}));
    this.paused=false;void this.fire('playing');return Promise.resolve();
  }
  pause(){this.paused=true;void this.fire('pause');}
  load(){}
  get src(){return this.loadedFrom;}
  set src(value){this.loadedFrom=value;}
}

function fixture({savedMuted,api=async()=>({items:[],pages:1}),orientation='portrait',reducedMotion=false,timers,getScope}={}){
  const documentEvents=new Element('document');
  const resizeCallbacks=[];
  const document={
    body:new Element('body'),documentElement:new Element('html'),
    createElement(tag){return createNode(tag,document);},
    querySelector(selector){return document.body.querySelector(selector);},
    querySelectorAll(selector){return document.body.querySelectorAll(selector);},
    activeElement:null,
    addEventListener:(...args)=>documentEvents.addEventListener(...args)
  };
  const storage=new Map();
  // 上次的选择必须在 setupReel 之前就存在，否则测不到「记住」这一层
  if(savedMuted!==undefined)storage.set('yingku.reel.muted',savedMuted?'1':'0');
  const source=readFileSync(new URL('../public/reel.js',import.meta.url),'utf8')
    .replace(/^import .*;\s*$/gm,'')
    .replace(/^export function /m,'function ');
  const sandbox={
    document,queueMicrotask,URLSearchParams,window:{innerHeight:900,matchMedia:()=>({matches:reducedMotion}),addEventListener(){},removeEventListener(){}},
    localStorage:{getItem:key=>storage.has(key)?storage.get(key):null,setItem:(key,value)=>storage.set(key,String(value))},
    Image:class{set src(_){}},
    IntersectionObserver:class{observe(){}unobserve(){}},
    ResizeObserver:class{constructor(callback){resizeCallbacks.push(callback);}observe(){}},
    setTimeout:timers?.setTimeout??setTimeout,clearTimeout:timers?.clearTimeout??clearTimeout,setInterval(...args){const timer=setInterval(...args);timer.unref();return timer;},clearInterval,
    api,icon:()=>'<svg></svg>',escapeHtml:String
  };
  runInNewContext(source,sandbox);
  const reel=sandbox.setupReel({refresh(){},orientation,getScope});
  const probe=reel._test;
  const dialog=document.body.querySelector('.reel-dialog');
  const track=dialog.querySelector('#reel-track');
  return {
    reel,dialog,track,probe,storage,document,documentEvents,resizeCallbacks,
    soundButton:dialog.querySelector('.reel-sound'),
    status:dialog.querySelector('.reel-status'),
    // 假 DOM 里 IntersectionObserver 不会真的回调：直接建一屏并激活它
    mount(item){
      const slide=probe.buildSlide(item);
      track.append(slide);
      probe.activate(slide);
      return {slide,video:slide.querySelector('video')};
    }
  };
}

test('刷视频默认有声音：新建的 video 没有 muted 属性，加载后也不静音',()=>{
  const f=fixture();
  const {slide,video}=f.mount({id:'v1',title:'测试视频'});
  assert.equal(slide.querySelector('video').getAttribute('muted'),null,'<video> 不应硬编码 muted');
  assert.equal(video.muted,false,'刷视频的 video 默认必须有声音');
  assert.equal(video.defaultMuted,false,'defaultMuted 也要为假，否则部分浏览器仍按静音处理');
});

test('扬声器开关可静音与恢复，并把选择记在本地',async()=>{
  const f=fixture();
  const {video}=f.mount({id:'v1',title:'测试视频'});
  assert.equal(f.soundButton.getAttribute('aria-label'),'静音','默认状态：按钮用于静音');
  assert.equal(f.soundButton.classList.contains('is-muted'),false);

  await f.soundButton.fire('click');
  assert.equal(video.muted,true,'点开关后应静音');
  assert.equal(f.storage.get('yingku.reel.muted'),'1','静音选择应被记住');
  assert.equal(f.soundButton.getAttribute('aria-label'),'打开声音');
  assert.equal(f.soundButton.getAttribute('aria-pressed'),'false');
  assert.equal(f.soundButton.classList.contains('is-muted'),true);

  await f.soundButton.fire('click');
  assert.equal(video.muted,false,'再点一次应恢复声音');
  assert.equal(f.storage.get('yingku.reel.muted'),'0');
  assert.equal(f.soundButton.getAttribute('aria-label'),'静音');
  assert.equal(f.soundButton.classList.contains('is-muted'),false);
});

test('上次手动静音过，这次打开刷视频仍然静音，并且每一屏都沿用',()=>{
  const f=fixture({savedMuted:true});
  const first=f.mount({id:'v1',title:'第一个'});
  assert.equal(first.video.muted,true,'记住的手动静音应生效');
  assert.equal(f.soundButton.classList.contains('is-muted'),true);
  const second=f.mount({id:'v2',title:'第二个'});
  assert.equal(second.video.muted,true,'新滑到的屏也要沿用当前开关');
});

test('浏览器拒绝带声音播放时退回静音并提示，点开关即可恢复',async()=>{
  const f=fixture();
  const {video}=f.mount({id:'v1',title:'测试视频'});
  video.blockUnmuted=true;

  f.probe.playVideo(video);
  await new Promise(resolve=>setImmediate(resolve));

  assert.equal(video.muted,true,'被拦截后应退回静音把视频先播起来');
  assert.equal(video.paused,false,'退回静音后应当真的在播放');
  assert.match(f.status.textContent,/静音/,'应提示用户声音已被浏览器拦下');
  assert.equal(f.soundButton.classList.contains('is-muted'),true,'开关要显示为静音');

  // 用户点开关是一次用户手势，浏览器从此放行带声音播放，此时应恢复声音
  video.blockUnmuted=false;
  await f.soundButton.fire('click');
  assert.equal(video.muted,false,'用户点击后应恢复声音');
  assert.equal(f.soundButton.classList.contains('is-muted'),false);
  assert.equal(f.storage.get('yingku.reel.muted'),'0','这次选择也要记下来，下次打开仍然有声音');
  assert.doesNotMatch(f.status.textContent,/拦截/,'声音恢复成功后不保留过期的拦截提示');
});

test('用户手势下仍被拒绝时不会卡住：保持播放并在下次点击重试声音',async()=>{
  const f=fixture();
  const {video}=f.mount({id:'v1',title:'测试视频'});
  video.blockUnmuted=true;
  f.probe.playVideo(video);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(video.muted,true,'第一次被拦截应退回静音');

  // 连用户手势也拦（例如系统级「禁止媒体自动播放」）：不能停住不播，也不能假装已经静音
  await f.soundButton.fire('click');
  assert.equal(video.paused,false,'这种极端情况下仍要继续静音播放，不能卡住');
  assert.equal(f.soundButton.classList.contains('is-muted'),false,'开关要跟随用户的选择，显示为已打开声音');
  assert.match(f.status.textContent,/不允许带声音播放/,'应提示用户声音没打开');

  // 系统设置放开后，下一次点击视频区域应当自动把声音补上
  video.blockUnmuted=false;
  f.probe.retrySound();
  assert.equal(video.muted,false,'下一次点击应重试成功并恢复声音');
  assert.equal(video.paused,false,'重试后仍在播放');
});

test('M 键同样可以切换声音',async()=>{
  const f=fixture();
  const {video}=f.mount({id:'v1',title:'测试视频'});
  await f.track.fire('keydown',{key:'m'});
  assert.equal(video.muted,true,'按 M 应静音');
  await f.track.fire('keydown',{key:'M'});
  assert.equal(video.muted,false,'再按 M 应恢复声音');
});

test('明确播放按钮立即切换，反馈随当前媒体事件更新而不是随按钮猜测',async()=>{
 const f=fixture(),{video}=f.mount({id:'v1',title:'播放测试'}),button=f.dialog.querySelector('.reel-play');assert.ok(button);
 await button.fire('click');assert.equal(video.paused,true);assert.equal(button.getAttribute('aria-label'),'播放');assert.equal(f.dialog.dataset.playback,'paused');
 await button.fire('click');assert.equal(video.paused,false);assert.equal(button.getAttribute('aria-label'),'暂停');
 await video.fire('waiting');assert.equal(f.dialog.dataset.playback,'loading');await video.fire('playing');assert.equal(f.dialog.dataset.playback,'playing');
 const next=f.mount({id:'v2',title:'当前'});await video.fire('waiting');assert.equal(f.dialog.dataset.playback,'playing');await next.video.fire('error');assert.equal(f.dialog.dataset.playback,'error');
});

test('时间及可访问滑块跟随实际播放，键盘seek不会改变播放状态，未知时长禁止定位',async()=>{
 const f=fixture(),{video}=f.mount({id:'v1',title:'进度测试'}),slider=f.dialog.querySelector('.reel-progress');assert.equal(slider.getAttribute('role'),'slider');assert.equal(slider.getAttribute('tabindex'),'0');
 video.currentTime=2;await video.fire('timeupdate');assert.equal(f.dialog.querySelector('.reel-time').textContent,'0:02 / 0:10');assert.equal(slider.getAttribute('aria-valuenow'),'2');
 await slider.fire('keydown',{key:'ArrowRight'});assert.equal(video.currentTime,7);assert.equal(video.paused,false);
 video.pause();await slider.fire('keydown',{key:'End'});assert.equal(video.currentTime,10);assert.equal(video.paused,true);
 await slider.fire('keydown',{key:'Home'});assert.equal(video.currentTime,0);video.duration=NaN;await video.fire('durationchange');await slider.fire('keydown',{key:'ArrowRight'});assert.equal(video.currentTime,0);assert.equal(slider.getAttribute('aria-disabled'),'true');
});

const row=(id,landscape=false)=>({id,title:'合成 '+id,state:'ready',width:landscape?1600:900,height:landscape?900:1600});
test('两种刷视频模式显示各自标识，首末导航准确，减少动画不平滑滚动',async()=>{
 for(const orientation of ['portrait','landscape']){
  const f=fixture({orientation,reducedMotion:true,api:async()=>({items:[row('a',orientation==='landscape'),row('b',orientation==='landscape')],pages:1})});await f.reel.open();
  try{assert.match(f.dialog.querySelector('.reel-mode').textContent,orientation==='portrait'?/竖屏/:/横屏/);const prev=f.dialog.querySelector('.reel-prev'),next=f.dialog.querySelector('.reel-next');assert.equal(prev.disabled,true);assert.equal(next.disabled,false);await next.fire('click');const second=f.track.children[1];assert.equal(second.scrolled.behavior,'auto');f.probe.activate(second);assert.equal(prev.disabled,false);assert.equal(next.disabled,true);assert.equal(f.dialog.querySelector('.reel-count').textContent,'2 / 2');}finally{f.reel.close();}
 }
});

test('标题可读全文并可展开，标题/收藏等控件按住不触发倍速',async()=>{
 const title='这是一段超过十四个字的完整合成标题用于检查两行展示与展开';const f=fixture(),{slide,video}=f.mount({id:'v1',title});const node=slide.querySelector('.reel-title');assert.equal(node.textContent,title);await node.fire('click');assert.equal(node.getAttribute('aria-expanded'),'true');
 for(const target of [node,slide.querySelector('.reel-fav')]){await f.track.fire('pointerdown',{target,pointerType:'mouse',button:0,clientX:0,clientY:0});await new Promise(r=>setTimeout(r,290));assert.equal(video.playbackRate,1);await f.track.fire('pointerup');}
});

test('关闭后首次请求无效，重开只显示新会话数据且迟到错误不覆盖状态',async()=>{
 let resolveOld,calls=0;const f=fixture({api:async path=>{if(!path.includes('?'))return {};if(++calls===1)return new Promise(r=>resolveOld=r);return {items:[row('fresh')],pages:1};}});
 const old=f.reel.open();f.reel.close();await f.reel.open();resolveOld({items:[row('old')],pages:1});await old;
 try{assert.equal(f.track.children.length,1);assert.equal(f.track.children[0].dataset.id,'fresh');assert.equal(f.reel.isOpen,true);}finally{f.reel.close();}
});

test('分页迟到不追加到重开会话，新的载入状态不被旧finally清除',async()=>{
 let resolvePage,resolveFresh,calls=0;const f=fixture({api:async path=>{if(!path.includes('?'))return {};calls++;if(calls===1)return {items:[row('first')],pages:2};if(calls===2)return new Promise(r=>resolvePage=r);if(calls===3)return {items:[row('fresh')],pages:2};return new Promise(r=>resolveFresh=r);}});
 await f.reel.open();f.reel.close();await f.reel.open();resolvePage({items:[row('late')],pages:2});await new Promise(r=>setImmediate(r));
 try{assert.deepEqual(f.track.children.map(s=>s.dataset.id),['fresh']);assert.equal(f.dialog.querySelector('.reel-next').disabled,true);resolveFresh({items:[row('fresh-next')],pages:2});await new Promise(r=>setImmediate(r));assert.deepEqual(f.track.children.map(s=>s.dataset.id),['fresh','fresh-next']);assert.equal(f.dialog.querySelector('.reel-next').disabled,false);}finally{f.reel.close();}
});

test('首次请求迟到失败不覆盖重开后的当前状态',async()=>{
 let rejectOld,calls=0;const f=fixture({api:async path=>{if(!path.includes('?'))return {};if(++calls===1)return new Promise((_,reject)=>rejectOld=reject);return {items:[row('fresh')],pages:1};}});
 const old=f.reel.open();f.reel.close();await f.reel.open();rejectOld(Error('迟到的失败'));await old;
 try{assert.equal(f.track.children[0].dataset.id,'fresh');assert.doesNotMatch(f.status.textContent,/迟到/);}finally{f.reel.close();}
});

test('单击等待期间换条不能让已离开的旧视频恢复播放',async()=>{
 const f=fixture({api:async()=>({items:[row('a'),row('b')],pages:1})});await f.reel.open();
 try{const first=f.track.children[0],second=f.track.children[1];await f.track.fire('click',{target:first.querySelector('.reel-toggle'),clientX:10,clientY:10});f.probe.activate(second);await new Promise(r=>setTimeout(r,320));assert.equal(first.querySelector('video').paused,true);assert.equal(second.querySelector('video').paused,false);}finally{f.reel.close();}
});

test('展开标题的滚动键留给标题，不冒泡换片或阻止默认滚动',async()=>{
 const f=fixture(),{slide}=f.mount({id:'v1',title:'超过十四字的长标题供展开后键盘滚动阅读'}),title=slide.querySelector('.reel-title');await title.fire('click');
 for(const key of ['ArrowDown','ArrowUp','PageDown','PageUp','Home','End']){let stopped=false,prevented=false;await title.fire('keydown',{key,stopPropagation(){stopped=true;},preventDefault(){prevented=true;}});assert.equal(stopped,true,key);assert.equal(prevented,false,key);}
});

test('媒体失败后浏览器自动pause不能把错误反馈覆盖成普通暂停',async()=>{
 const f=fixture(),{video}=f.mount({id:'broken',title:'合成失败视频'});video.error={code:4};await video.fire('error');video.pause();assert.equal(f.dialog.dataset.playback,'error');assert.match(f.dialog.querySelector('.reel-feedback').textContent,/无法播放/);
 video.error=null;await video.fire('playing');assert.equal(f.dialog.dataset.playback,'playing');
 const fresh=f.mount({id:'fresh',title:'下一条'});assert.equal(f.dialog.dataset.playback,'playing');assert.equal(fresh.video.paused,false);
});

test('首个方向空页继续查下一页，载入失败可重试并正确更新导航计数',async()=>{
 let calls=0;const f=fixture({api:async path=>{if(!path.includes('?'))return {};calls++;if(calls===1)return {items:[row('wrong',true)],pages:3};if(calls===2)return {items:[row('a')],pages:3};if(calls===3)throw Error('合成分页失败');return {items:[row('b')],pages:3};}});
 await f.reel.open();await new Promise(r=>setImmediate(r));
 try{assert.equal(f.track.children[0].dataset.id,'a');assert.equal(f.dialog.querySelector('.reel-next').disabled,false);assert.match(f.status.textContent,/失败/);assert.match(f.dialog.querySelector('.reel-count').textContent,/已载入/);await f.dialog.querySelector('.reel-next').fire('click');const second=f.track.children[1];assert.ok(second);f.probe.activate(second);assert.equal(f.dialog.querySelector('.reel-next').disabled,true);}finally{f.reel.close();}
});

function manualClock(){
 let now=0,next=0;const jobs=new Map();
 return {setTimeout(fn,delay){const id=++next;jobs.set(id,{fn,at:now+delay});return id;},clearTimeout(id){jobs.delete(id);},
  advance(ms){const end=now+ms;for(;;){const first=[...jobs].filter(([,job])=>job.at<=end).sort((a,b)=>a[1].at-b[1].at)[0];if(!first)break;now=first[1].at;jobs.delete(first[0]);first[1].fn();}now=end;}};
}

test('刷视频冻结打开时的筛选条件，分页不继承列表页码且正确编码搜索文字',async()=>{
 const query={view:'favorites',group:'g1',q:'海 & ? # "岸"',sort:'title',page:'99',limit:'999'},requests=[];let contextReads=0;
 const f=fixture({getScope:()=>{contextReads++;return {name:'当前列表',label:'收藏 · 海 & ? # "岸"',query};},api:async path=>{if(!path.includes('?'))return {};const params=new URLSearchParams(path.split('?')[1]);requests.push(Object.fromEntries(params));return {items:Number(params.get('page'))===1?[row('a'),row('b'),row('c')]:[row('next')],pages:2};}});
 await f.reel.open();try{query.group='changed';query.q='later';f.probe.activate(f.track.children[1]);await new Promise(r=>setImmediate(r));assert.equal(requests.length,2);for(const request of requests){assert.equal(request.view,'favorites');assert.equal(request.group,'g1');assert.equal(request.q,'海 & ? # "岸"');assert.equal(request.sort,'title');assert.equal(request.limit,'48');}assert.deepEqual(requests.map(r=>r.page),['1','2']);assert.equal(contextReads,1);assert.equal(f.dialog.querySelector('.reel-mode').textContent,'竖屏 · 当前列表');assert.match(f.probe.active.querySelector('.reel-range-description').textContent,/收藏 · 海/);}finally{f.reel.close();}
});
test('方向空页后的分页仍保持本轮范围，重开才读取新范围',async()=>{
 let selected={name:'分组',label:'分组：山间',query:{group:'g1'}},reads=0;const requests=[];
 const f=fixture({getScope:()=>{reads++;return selected;},api:async path=>{if(!path.includes('?'))return {};const params=new URLSearchParams(path.split('?')[1]);requests.push(Object.fromEntries(params));return {items:params.get('group')==='g1'&&params.get('page')==='1'?[row('wrong',true)]:[row(params.get('group')||'favorite')],pages:2};}});
 await f.reel.open();assert.deepEqual(requests.slice(0,2).map(r=>r.group),['g1','g1']);f.reel.close();selected={name:'收藏',label:'我的收藏',query:{view:'favorites'}};await f.reel.open();try{assert.equal(reads,2);assert.equal(requests[2].view,'favorites');assert.equal(requests[2].group,undefined);assert.equal(requests[2].page,'1');assert.equal(f.dialog.querySelector('.reel-mode').textContent,'竖屏 · 收藏');assert.match(f.probe.active.querySelector('.reel-range-description').textContent,/我的收藏/);}finally{f.reel.close();}
});
test('换范围重开后旧范围迟到响应不能覆盖新队列与范围标题',async()=>{
 let resolveOld,selected='old',calls=0;const f=fixture({getScope:()=>({name:'分组',label:'分组：'+selected,query:{group:selected}}),api:async path=>{if(!path.includes('?'))return {};if(++calls===1)return new Promise(r=>resolveOld=r);return {items:[row('fresh')],pages:1};}});
 const old=f.reel.open();f.reel.close();selected='new';await f.reel.open();resolveOld({items:[row('stale')],pages:1});await old;try{assert.deepEqual(f.track.children.map(s=>s.dataset.id),['fresh']);assert.match(f.dialog.querySelector('.reel-mode').title,/分组：new/);assert.doesNotMatch(f.probe.active.querySelector('.reel-range-description').textContent,/old/);}finally{f.reel.close();}
});
async function immersiveFixture(options={}){
 const clock=manualClock(),f=fixture({timers:clock,api:async()=>({items:[row('a'),row('b')],pages:1}),...options});
 await f.reel.open();return {...f,clock,video:f.probe.active.querySelector('video')};
}
const hidden=f=>f.dialog.classList.contains('controls-hidden');

for(const pointerType of ['mouse','touch'])test(`${pointerType}长按倍速容忍轻微抖动，超过阈值或松手才恢复`,async()=>{
 const f=await immersiveFixture();try{
  const target=f.probe.active.querySelector('.reel-toggle'),event={target,pointerType,button:0,pointerId:8,clientX:100,clientY:100};
  await f.track.fire('pointerdown',event);f.clock.advance(500);assert.equal(f.video.playbackRate,2);
  await f.track.fire('pointermove',{...event,clientX:101});assert.equal(f.video.playbackRate,2,'一像素抖动不能取消倍速');
  await f.track.fire('pointermove',{...event,clientX:110,clientY:109});assert.equal(f.video.playbackRate,2,'阈值内继续倍速');
  await f.track.fire('pointermove',{...event,clientX:115});assert.equal(f.video.playbackRate,1,'超过14像素取消');
  await f.track.fire('pointerup',event);
  await f.track.fire('pointerdown',event);f.clock.advance(500);assert.equal(f.video.playbackRate,2);
  await f.track.fire('pointerup',event);assert.equal(f.video.playbackRate,1);assert.equal(f.video.paused,false);
 }finally{f.reel.close();}
});

test('长按启动前滑动取消，指针取消或换条不遗留倍速',async()=>{
 const f=await immersiveFixture();try{
  const target=f.probe.active.querySelector('.reel-toggle'),event={target,pointerType:'touch',pointerId:9,clientX:100,clientY:100};
  await f.track.fire('pointerdown',event);f.clock.advance(100);await f.track.fire('pointermove',{...event,clientY:116});f.clock.advance(500);assert.equal(f.video.playbackRate,1);
  await f.track.fire('pointerup',event);await f.track.fire('pointerdown',event);f.clock.advance(500);assert.equal(f.video.playbackRate,2);
  await f.track.fire('pointercancel',event);assert.equal(f.video.playbackRate,1);
  await f.track.fire('pointerdown',event);f.clock.advance(500);assert.equal(f.video.playbackRate,2);
  const previous=f.video;f.probe.activate(f.track.children[1]);assert.equal(previous.paused,true);assert.equal(f.probe.active.querySelector('video').playbackRate,1);
 }finally{f.reel.close();}
});

test('正常播放静止后收起控件，鼠标活动唤回且画面不暂停',async()=>{
 const f=await immersiveFixture();try{f.clock.advance(2600);assert.equal(hidden(f),true);await f.dialog.fire('pointermove',{target:f.track,pointerType:'mouse'});assert.equal(hidden(f),false);assert.equal(f.video.paused,false);f.clock.advance(2600);assert.equal(hidden(f),true);}finally{f.reel.close();}
});
test('暂停、加载及错误时控件保持显示，恢复播放后才再次收起',async()=>{
 const f=await immersiveFixture();try{f.clock.advance(2600);f.video.pause();assert.equal(hidden(f),false);f.clock.advance(5000);assert.equal(hidden(f),false);await f.video.play();await f.video.fire('waiting');f.clock.advance(5000);assert.equal(hidden(f),false);f.video.error={code:4};await f.video.fire('error');f.clock.advance(5000);assert.equal(hidden(f),false);f.probe.activate(f.track.children[1]);f.clock.advance(2600);assert.equal(hidden(f),true);}finally{f.reel.close();}
});
test('触屏隐藏后第一次轻触仅唤回，不冒泡触发暂停或倍速',async()=>{
 const f=await immersiveFixture();try{f.clock.advance(2600);const target=f.probe.active.querySelector('.reel-toggle');let stopped=false;await f.dialog.fire('pointerdown',{target,pointerType:'touch',pointerId:1,clientX:40,clientY:40,stopPropagation(){stopped=true;}});assert.equal(hidden(f),false);assert.equal(stopped,true);await f.dialog.fire('pointerup',{target,pointerType:'touch',pointerId:1,clientX:40,clientY:40});let consumed=false;await f.dialog.fire('click',{target,stopImmediatePropagation(){consumed=true;}});assert.equal(consumed,true);f.clock.advance(300);assert.equal(f.video.paused,false);assert.equal(f.video.playbackRate,1);}finally{f.reel.close();}
});
test('控件聚焦、指针停留和展开标题期间不隐藏，离开后恢复计时',async()=>{
 const f=await immersiveFixture();try{const sound=f.soundButton;await f.dialog.fire('pointermove',{target:sound,pointerType:'mouse'});f.clock.advance(5000);assert.equal(hidden(f),false);await f.dialog.fire('pointermove',{target:f.track,pointerType:'mouse'});sound.focus();await f.dialog.fire('focusin',{target:sound});f.clock.advance(5000);assert.equal(hidden(f),false);f.track.focus();await f.dialog.fire('focusin',{target:f.track});const title=f.probe.active.querySelector('.reel-title');title.classList.add('is-expanded');await f.dialog.fire('click',{target:title});f.clock.advance(5000);assert.equal(hidden(f),false);title.classList.remove('is-expanded');await f.dialog.fire('click',{target:title});f.clock.advance(2600);assert.equal(hidden(f),true);}finally{f.reel.close();}
});
test('关闭清理收起计时，重开从显示控件开始',async()=>{
 const f=await immersiveFixture();f.clock.advance(2000);f.reel.close();f.clock.advance(6000);assert.equal(hidden(f),false);await f.reel.open();try{assert.equal(hidden(f),false);f.clock.advance(2400);assert.equal(hidden(f),false);f.clock.advance(200);assert.equal(hidden(f),true);}finally{f.reel.close();}
});
test('触屏拖动进度松手后重新计时，静止播放会收起控件',async()=>{
 const f=await immersiveFixture();try{const slider=f.dialog.querySelector('.reel-progress');slider.getBoundingClientRect=()=>({left:0,width:100,right:100});const event={target:slider,pointerType:'touch',pointerId:3,clientX:30,clientY:10};await f.dialog.fire('pointerdown',event);await slider.fire('pointerdown',event);f.clock.advance(4000);assert.equal(hidden(f),false);await f.dialog.fire('pointerup',event);await slider.fire('pointerup',event);f.clock.advance(2600);assert.equal(hidden(f),true);assert.equal(f.video.paused,false);}finally{f.reel.close();}
});
test('视口对齐不能延迟覆盖随后发生的用户换条滚动',async()=>{
 const f=await immersiveFixture();try{f.track.clientHeight=900;f.track.scrollTop=0;f.resizeCallbacks[0]();f.track.scrollTop=900;f.clock.advance(200);assert.equal(f.track.scrollTop,900,'后续用户换条不能被旧resize计时拉回');}finally{f.reel.close();}
});
function nativeFullscreen(f){
 const stage=f.dialog.querySelector('.reel-stage');let requests=0,exits=0;
 stage.requestFullscreen=async()=>{requests++;assert.notEqual(stage.tagName,'DIALOG');f.document.fullscreenElement=stage;await f.documentEvents.fire('fullscreenchange');};
 f.document.exitFullscreen=async()=>{exits++;f.document.fullscreenElement=null;await f.documentEvents.fire('fullscreenchange');};
 return {stage,get requests(){return requests;},get exits(){return exits;}};
}
test('全屏使用视频舞台，进入退出保留同一视频、进度和暂停状态',async()=>{
 const f=await immersiveFixture();try{const native=nativeFullscreen(f),button=f.dialog.querySelector('.reel-fullscreen');assert.ok(button,'应提供全屏按钮');f.video.pause();f.video.currentTime=4.5;await button.fire('click');assert.equal(f.document.fullscreenElement,native.stage);assert.equal(button.getAttribute('aria-pressed'),'true');assert.match(button.getAttribute('aria-label'),/退出全屏/);await button.fire('click');assert.equal(f.document.fullscreenElement,null);assert.equal(f.video.currentTime,4.5);assert.equal(f.video.paused,true);assert.equal(native.requests,1);assert.equal(native.exits,1);}finally{f.reel.close();}
});
test('全屏不可用或被拒绝时如实提示，不伪装为原生全屏',async()=>{
 const f=await immersiveFixture();try{const button=f.dialog.querySelector('.reel-fullscreen');assert.ok(button);await button.fire('click');assert.equal(button.getAttribute('aria-pressed'),'false');assert.match(f.status.textContent,/不支持/);f.dialog.querySelector('.reel-stage').requestFullscreen=async()=>{throw Error('denied');};await button.fire('click');assert.equal(button.getAttribute('aria-pressed'),'false');assert.match(f.status.textContent,/未能|无法/);assert.equal(f.video.paused,false);}finally{f.reel.close();}
});
test('只有不返回Promise的旧全屏接口时明确提示不支持，不发起无法追踪的请求',async()=>{
 const f=await immersiveFixture();try{let called=0;f.dialog.querySelector('.reel-stage').webkitRequestFullscreen=()=>{called++;};await f.dialog.querySelector('.reel-fullscreen').fire('click');assert.equal(called,0);assert.match(f.status.textContent,/不支持/);assert.equal(f.video.paused,false);}finally{f.reel.close();}
});
test('全屏中的Esc先退出全屏；关闭仅退出当前刷视频拥有的全屏',async()=>{
 const f=await immersiveFixture();const native=nativeFullscreen(f),button=f.dialog.querySelector('.reel-fullscreen');try{assert.ok(button);await button.fire('click');await f.dialog.fire('cancel');await new Promise(r=>setImmediate(r));assert.equal(f.reel.isOpen,true);assert.equal(f.document.fullscreenElement,null);await button.fire('click');f.reel.close();await new Promise(r=>setImmediate(r));assert.equal(f.document.fullscreenElement,null);await f.reel.open();f.document.fullscreenElement=new Element('div');f.reel.close();assert.equal(native.exits,2);}finally{f.reel.close();}
});
test('关闭期间迟到的全屏请求成功时退出，不留空白全屏',async()=>{
 const f=await immersiveFixture();let resolve;const native=nativeFullscreen(f),button=f.dialog.querySelector('.reel-fullscreen');try{assert.ok(button);native.stage.requestFullscreen=()=>new Promise(r=>resolve=()=>{f.document.fullscreenElement=native.stage;r();});const pending=button.fire('click');await new Promise(r=>setImmediate(r));f.reel.close();resolve();await pending;assert.equal(f.document.fullscreenElement,null);assert.equal(f.reel.isOpen,false);}finally{f.reel.close();}
});

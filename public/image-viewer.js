// 全屏图片查看器。
// 在「适应窗口」状态下，前后各一张图片会以卡片形式靠紧叠放在当前图片两侧（当前图居中在最上层），
// 每张侧图保留自身比例并尽量露出内容；悬停可完整查看，点击即可翻页。
// 一旦放大或拖动查看细节，两侧卡片会收起，只保留当前图片，避免干扰。
import {stackGeometry} from './image-stack.js';

export function createImageViewer({onChange=()=>{},onDeleteRequest=()=>{},onStep=()=>{},onClose=()=>{},onFilmstripToggle=()=>{}}={}) {
  const el=id=>document.getElementById(id),box=el('lightbox'),stage=el('lb-stage'),host=el('lb-host'),placeholder=el('lb-placeholder'),stack=el('lb-stack'),pedestal=el('lb-pedestal');
  const LAYER_IDS=['lb-layer-a','lb-layer-b'];
  let revision=0,candidate=null,current=null,currentImage=null,currentLayer=null,scale=null,rotation=0,pan=null,swipe=null,panned=false,failed=null,isOpen=false,neighbors=null;
  const pointers=new Map();            // 当前按下的指针，用于捏合
  let pinch=null,tapAt=0,tapPoint=null,ignoreTapClose=false;
  const DOUBLE_TAP_MS=300,TAP_SLOP=12,PINCH_SLOP=10;
  const controls=['lb-fit','lb-actual','lb-zoom-out','lb-zoom-in','lb-rotate-left','lb-rotate-right','lb-angle-toggle','lb-rotation','lb-rotate-reset','lb-delete'];
  let idleTimer=null,idleRevision=0,controlsHovered=false,wakeTap=false,invoker=null,invokedId=null;
  let viewMode='focus';
  try{const saved=globalThis.localStorage?.getItem('yingku.imageViewMode');if(saved==='stack'||saved==='focus')viewMode=saved;}catch{}
  function renderViewMode(){
    for(const mode of ['stack','focus']){
      el('lb-mode-'+mode)?.setAttribute?.('aria-pressed',String(mode===viewMode));
      el('lb-quick-'+mode)?.setAttribute?.('aria-pressed',String(mode===viewMode));
    }
    const mobStack=el('lb-mob-stack');
    if(mobStack){
      const isStack=viewMode==='stack';
      mobStack.setAttribute?.('aria-pressed',String(isStack));
      mobStack.classList?.toggle?.('is-active',isStack);
      mobStack.textContent=isStack?'单人':'叠放';
    }
  }
  function setViewMode(mode){
    viewMode=mode;try{globalThis.localStorage?.setItem('yingku.imageViewMode',mode);}catch{}
    renderViewMode();applyStack();syncPedestal();reveal();
  }
  for(const mode of ['stack','focus']){
    if(el('lb-mode-'+mode))el('lb-mode-'+mode).onclick=()=>setViewMode(mode);
    if(el('lb-quick-'+mode))el('lb-quick-'+mode).onclick=()=>setViewMode(mode);
  }
  if(el('lb-mob-stack'))el('lb-mob-stack').onclick=()=>setViewMode(viewMode==='stack'?'focus':'stack');
  renderViewMode();
  const controlFocus=()=>document.activeElement!==box&&box.contains?.(document.activeElement);
  function armIdle(){
    clearTimeout(idleTimer);const ticket=++idleRevision;if(!isOpen)return;
    idleTimer=setTimeout(()=>{
      if(ticket!==idleRevision||!isOpen)return;
      if(controlsHovered||controlFocus()||anglePanelOpen||el('lb-more')?.open||document.querySelector('dialog[open]')||pointers.size||pan||pinch||candidate){armIdle();return;}
      box.classList.add('controls-hidden');
    },2500);
  }
  function reveal(){box.classList.remove('controls-hidden');armIdle();}
  function activity(event){
    if(event.type==='pointermove'||event.type==='pointerdown'){
      controlsHovered=Boolean(event.target?.closest?.('[data-viewer-controls]'));
      if(!controlsHovered&&controlFocus())box.focus?.({preventScroll:true});
    }
    reveal();
  }
  function focusables(){return [...box.querySelectorAll('button:not(:disabled),a[href],input:not(:disabled),summary,[tabindex="0"]')].filter(e=>(!e.getClientRects||e.getClientRects().length)&&!e.hidden&&(!e.closest?.('details:not([open])')||e.tagName==='SUMMARY')&&(typeof getComputedStyle!=='function'||getComputedStyle(e).visibility==='visible'));}
  box.addEventListener('pointermove',activity);
  box.addEventListener('pointerdown',event=>{wakeTap=event.pointerType==='touch'&&box.classList.contains('controls-hidden');activity(event);},true);
  // 在子卡片/错误按钮处理点击之前消费首触，避免先翻图或弹出删除确认。
  box.addEventListener('click',event=>{if(wakeTap){wakeTap=false;event.preventDefault();event.stopPropagation();}},true);
  box.addEventListener('pointerleave',()=>{controlsHovered=false;armIdle();});
  box.addEventListener('focusin',reveal);box.addEventListener('focusout',armIdle);
  // 捕获阶段也能收回被异步换图移到背景的焦点；原生确认弹窗仍由浏览器管理。
  document.addEventListener('keydown',event=>{
    if(!isOpen||document.querySelector('dialog[open]'))return;
    reveal();
    if(event.key!=='Tab')return;
    const entries=focusables(),active=document.activeElement,first=entries[0],last=entries.at(-1);
    if(!entries.length){event.preventDefault();box.focus?.();return;}
    if(active===box||!box.contains?.(active)||active?.disabled||(event.shiftKey&&active===first)||(!event.shiftKey&&active===last)){
      event.preventDefault();(event.shiftKey?last:first).focus();
    }
  },true);
  el('lb-filmstrip').hidden=true;
  function toggleFilmstrip(){
    const film=el('lb-filmstrip');
    film.hidden=!film.hidden;
    el('lb-filmstrip-toggle').setAttribute('aria-expanded',String(!film.hidden));
    if(el('lb-mob-filmstrip')){
      el('lb-mob-filmstrip').setAttribute?.('aria-expanded',String(!film.hidden));
      el('lb-mob-filmstrip').classList?.toggle?.('is-active',!film.hidden);
    }
    onFilmstripToggle(!film.hidden);
    requestAnimationFrame(syncPedestal);
    reveal();
  }
  el('lb-filmstrip-toggle').onclick=toggleFilmstrip;
  if(el('lb-mob-filmstrip'))el('lb-mob-filmstrip').onclick=toggleFilmstrip;
  function syncPedestal(){
    if(!pedestal)return;
    const bg=box?.dataset?.lbBg;
    if(!isOpen||!currentImage||scale!==null||rotation!==0||candidate||bg==='checker'){
      pedestal.hidden=true;
      return;
    }
    const imgBox=currentImage.getBoundingClientRect?.();
    const stageBox=stage.getBoundingClientRect?.();
    if(!(imgBox?.width>0&&imgBox?.height>0&&stageBox?.width>0)){
      pedestal.hidden=true;
      return;
    }
    const h=Math.round(imgBox.height*0.68);
    pedestal.style.left=`${Math.round(imgBox.left-stageBox.left)}px`;
    pedestal.style.top=`${Math.round(imgBox.bottom-stageBox.top-h)}px`;
    pedestal.style.width=`${Math.round(imgBox.width)}px`;
    pedestal.style.height=`${h}px`;
    pedestal.hidden=false;
  }
  function cancel(){if(candidate){candidate.image.onload=candidate.image.onerror=null;candidate.image.removeAttribute('src');candidate.resolve(false);candidate=null;}}
  // 始终取到两个图层元素；缺失时留 undefined 占位，保持下标位置稳定
  function layers(){return LAYER_IDS.map(id=>el(id));}
  // 候选尚未挂载，始终选择当前画面之外的图层；连续换图也不会提前清空当前图。
  function freeLayer(){const [first,second]=layers();const busy=currentLayer;return busy===first?second:first;}
  // 只有「适应窗口」且不在加载中时才展示两侧叠放，放大/拖动时收起
  function stackVisible(){return Boolean(viewMode==='stack'&&isOpen&&scale===null&&rotation===0&&!candidate&&currentImage);}
  // 按当前图片的真实比例算出主图与两侧卡片的尺寸，再落到内联样式上
  function applyStackGeometry(){
    if(!stack||!currentImage)return;
    const cards={'previous':stack.querySelector('.lb-stack-card.previous'),'next':stack.querySelector('.lb-stack-card.next')};
    const sizeOf=direction=>{
      const row=neighbors?.[direction];
      if(!row?.thumbType)return null;
      if(Number(row.width)>0&&Number(row.height)>0)return row;
      const image=cards[direction]?.querySelector('img');
      return {width:image?.naturalWidth,height:image?.naturalHeight};
    };
    const geometry=stackGeometry(
      {width:stage.clientWidth,height:stage.clientHeight},
      {width:currentImage.naturalWidth,height:currentImage.naturalHeight},
      {previous:sizeOf('previous'),next:sizeOf('next')}
    );
    if(!geometry){
      host.style.removeProperty('--lb-main-width');
      host.style.removeProperty('--lb-main-height');
      for(const card of Object.values(cards))card?.style.removeProperty('width');
      return;
    }
    host.style.setProperty('--lb-main-width',`${geometry.main.width}px`);
    host.style.setProperty('--lb-main-height',`${geometry.main.height}px`);
    for(const [direction,card] of Object.entries(cards)){
      if(!card)continue;
      const box=geometry[direction];
      if(!box)continue;
      card.style.width=`${box.width}px`;
      card.style.height=`${box.height}px`;
      // 用 left 定位（而非 transform），避免旋转把水平偏移一起转掉
      card.style.left=`calc(50% + ${box.left}px)`;
    }
  }
  function applyStack(){if(!stack)return;applyStackGeometry();stack.hidden=!stackVisible();}
  function stackCard(direction,row){
    if(!row||!row.thumbType)return '';
    const label=direction==='previous'?'上一张':'下一张';
    const hint=direction==='previous'?'‹ 上一张':'下一张 ›';
    return `<button type="button" class="lb-stack-card ${direction}" data-step="${direction}" aria-label="${label}：${escapeAttribute(row.title)}" title="${label}"><span class="thumb-picture"><img src="/image-thumbnails/${row.id}?v=${row.thumbVersion||0}" alt="" loading="lazy" draggable="false"></span><span class="lb-stack-hint" aria-hidden="true">${hint}</span></button>`;
  }
  function escapeAttribute(value){return String(value??'').replace(/"/g,'&quot;');}
  function renderStack(){
    if(!stack)return;
    stack.innerHTML=stackCard('previous',neighbors?.previous)+stackCard('next',neighbors?.next);
    for(const card of stack.querySelectorAll('[data-step]'))card.onclick=e=>{e.stopPropagation();if(!candidate)onStep(card.dataset.step);};
    for(const image of stack.querySelectorAll('img'))image.onload=()=>applyStack();
    applyStack();
  }
  function zoomAnchor(point){
    const imageBox=currentImage.getBoundingClientRect?.(),stageBox=stage.getBoundingClientRect();
    if(!imageBox?.width||!imageBox.height)return null;
    const x=point?.x??stage.clientWidth/2,y=point?.y??stage.clientHeight/2;
    const clamp=value=>Math.max(0,Math.min(1,value));
    return {x,y,u:clamp((stageBox.left+x-imageBox.left)/imageBox.width),v:clamp((stageBox.top+y-imageBox.top)/imageBox.height)};
  }
  function rotatedSize(angle=rotation){
    const radians=angle*Math.PI/180,c=Math.abs(Math.cos(radians)),s=Math.abs(Math.sin(radians));
    return {width:currentImage.naturalWidth*c+currentImage.naturalHeight*s,height:currentImage.naturalWidth*s+currentImage.naturalHeight*c};
  }
  function applyScale(anchor=null){if(!currentImage)return;
    const fit=scale===null,rotated=rotation!==0,size=rotatedSize();
    const renderedScale=scale??Math.min(stage.clientWidth/size.width,stage.clientHeight/size.height,1);
    const pixels=fit&&rotated?Math.floor:Math.round;
    host.classList.toggle('fit',fit);host.classList.toggle('rotated',rotated);stage.classList.toggle('rotated',rotated);
    currentImage.style.transform=rotated?`rotate(${rotation}deg)`:'';
    currentImage.style.width=fit&&!rotated?'':`${pixels(currentImage.naturalWidth*renderedScale)}px`;
    currentImage.style.height=fit&&!rotated?'':`${pixels(currentImage.naturalHeight*renderedScale)}px`;
    // The scroll canvas follows the rotated bounds; fit without rotation keeps the existing card layout.
    host.style.width=fit&&!rotated?'':`${Math.ceil(size.width*renderedScale-1e-7)}px`;
    host.style.height=fit&&!rotated?'':`${Math.ceil(size.height*renderedScale-1e-7)}px`;
    el('lb-zoom-label').textContent=fit?'适应':`${Math.round(scale*100)}%`;
    el('lb-fit').setAttribute('aria-pressed',String(fit));el('lb-actual').setAttribute('aria-pressed',String(!fit&&scale===1));
    el('lb-rotation').value=String(rotation);el('lb-rotation-label').textContent=`${rotation}°`;applyStack();syncPedestal();
    if(fit){stage.scrollLeft=stage.scrollTop=0;}
    else if(anchor){const imageBox=currentImage.getBoundingClientRect(),stageBox=stage.getBoundingClientRect();
      stage.scrollLeft+=imageBox.left+imageBox.width*anchor.u-stageBox.left-anchor.x;
      stage.scrollTop+=imageBox.top+imageBox.height*anchor.v-stageBox.top-anchor.y;
    }
  }
  function rotate(angle){
    if(!currentImage||!Number.isFinite(angle))return;
    const anchor=zoomAnchor(),before=rotatedSize(),delta=(angle-rotation)*Math.PI/180;
    rotation=angle>=-180&&angle<=180?angle:((angle+180)%360+360)%360-180;
    if(anchor){const after=rotatedSize(),x=(anchor.u-.5)*before.width,y=(anchor.v-.5)*before.height;
      anchor.u=.5+(x*Math.cos(delta)-y*Math.sin(delta))/after.width;
      anchor.v=.5+(x*Math.sin(delta)+y*Math.cos(delta))/after.height;
    }
    applyScale(anchor);
  }
  // 工具栏收敛：角度滑块与「更多」按需展开，收起时把焦点交还给触发按钮
  let anglePanelOpen=false;
  function setAnglePanel(open,{focus=false}={}){
    anglePanelOpen=Boolean(open);
    const panel=el('lb-rotation-panel'),toggle=el('lb-angle-toggle');
    if(panel)panel.hidden=!anglePanelOpen;
    if(toggle)toggle.setAttribute('aria-expanded',String(anglePanelOpen));
    if(focus&&anglePanelOpen)el('lb-rotation')?.focus?.();
  }
  function closeMore({focus=false}={}){
    setAnglePanel(false);
    const more=el('lb-more');
    if(more&&more.open){more.open=false;if(focus)el('lb-more-toggle')?.focus?.();}
  }
  function buttons(active){for(const id of controls)el(id).disabled=!active;if(el('lb-favorite'))el('lb-favorite').disabled=!active;if(el('lb-mob-fav'))el('lb-mob-fav').disabled=!active;el('lb-download').classList.toggle('disabled',!active);el('lb-download').setAttribute('aria-disabled',String(!active));if(!active){el('lb-download').removeAttribute('href');setAnglePanel(false);closeMore();}}
  function releaseLayerImages(layer){
    if(!layer)return;
    for(const img of layer.querySelectorAll?.('img')??[])img.removeAttribute?.('src');
    for(const child of layer.children??[])child.removeAttribute?.('src');
  }
  function retire(layer){if(layer&&layer!==currentLayer){releaseLayerImages(layer);layer.replaceChildren();}}
  function clear(){revision++;cancel();clearTimeout(idleTimer);idleRevision++;box.classList.remove('controls-hidden');pointers.clear();pinch=pan=swipe=null;tapAt=0;tapPoint=null;wakeTap=false;const containers=layers();for(const layer of containers){releaseLayerImages(layer);layer?.replaceChildren();}if(!containers.some(Boolean)){releaseLayerImages(host);host.replaceChildren();}currentImage=currentLayer=current=failed=null;scale=null;rotation=0;neighbors=null;host.style.width=host.style.height='';host.classList.add('fit');host.classList.remove('rotated');stage.classList.remove('rotated');el('lb-rotation').value='0';el('lb-rotation-label').textContent='0°';placeholder.removeAttribute('src');placeholder.classList.remove('show');
    box.setAttribute('aria-busy','false');el('lb-fit').setAttribute('aria-pressed','false');el('lb-actual').setAttribute('aria-pressed','false');
    el('lb-title').textContent='';el('lb-dimensions').textContent='';el('lb-status').textContent='';el('lb-counter').textContent='';buttons(false);renderStack();syncPedestal();}
  function show(row){revision++;const ticket=revision;cancel();failed=null;box.setAttribute('aria-busy','true');el('lb-status').textContent=`正在加载：${row.title}`;
    const next=freeLayer()||host;
    // 下一张解码完成前保留当前画面，避免慢加载时闪黑。
    const previousLayer=currentLayer&&currentLayer!==next?currentLayer:null;
    placeholder.classList.toggle('show',!currentImage&&Boolean(row.thumbType));
    if(row.thumbType)placeholder.src=`/image-thumbnails/${row.id}?v=${row.thumbVersion}`;else placeholder.removeAttribute('src');
    return new Promise(resolve=>{const image=new Image();image.alt=row.title;image.decoding='async';image.className='lb-image';candidate={image,resolve};
      image.onload=()=>{if(ticket!==revision)return;candidate=null;image.onload=image.onerror=null;box.setAttribute('aria-busy','false');
        // 在同一帧提交新图与尺寸，再回收旧层，避免两种比例交叉叠影。
        next.replaceChildren(image);next.style.opacity='1';next.classList.add('ready');
        currentLayer=next;currentImage=image;current=row;scale=null;rotation=0;applyScale();
        image.classList.add('ready');placeholder.classList.remove('show');retire(previousLayer);
        if(typeof matchMedia==='function'&&!matchMedia('(prefers-reduced-motion: reduce)').matches)image.animate?.([{opacity:.9},{opacity:1}],{duration:120});
        el('lb-title').textContent=row.title;el('lb-dimensions').textContent=`${image.naturalWidth} × ${image.naturalHeight}`;el('lb-status').textContent='';
        el('lb-download').href=`/image-media/${row.id}?download=1`;el('lb-download').download=row.originalName||row.title;buttons(true);
        applyStack();requestAnimationFrame(syncPedestal);reveal();onChange(row);resolve(true);
      };
      image.onerror=()=>{if(ticket!==revision)return;candidate=null;failed=row;box.setAttribute('aria-busy','false');image.onload=image.onerror=null;image.removeAttribute('src');placeholder.classList.remove('show');el('lb-status').textContent=`「${row.title}」无法显示，文件可能损坏或浏览器不支持。${current?`仍在显示「${current.title}」。`:'尚未显示原图。'}`;
        if(currentLayer)currentLayer.style.opacity='1';
        if(document.createElement){const a=document.createElement('a');a.href=`/image-media/${row.id}?download=1`;a.textContent=`下载「${row.title}」原图`;a.className='error-download';
          const remove=document.createElement('button');remove.type='button';remove.textContent=`删除「${row.title}」`;remove.className='error-delete danger';remove.onclick=()=>onDeleteRequest(row);el('lb-status').append(a,remove);}resolve(false);
      };
      const ver=Number(row.thumbVersion)||0;
      image.src=ver?`/image-media/${row.id}?v=${ver}`:`/image-media/${row.id}`;
    });
  }
  function open(row){const first=!isOpen;if(first){invoker=document.activeElement;invokedId=row.id;controlsHovered=false;}isOpen=true;box.hidden=false;if(document.documentElement?.style)document.documentElement.style.overflow='hidden';
    document.body.style.overflow='hidden';if(first)box.focus?.({preventScroll:true});reveal();return show(row);}
  function close({restoreFocus=true}={}){if(!isOpen)return;const last=current;isOpen=false;box.hidden=true;if(document.documentElement?.style)document.documentElement.style.overflow='';
    document.body.style.overflow='';clear();const handled=onClose(last,{restoreFocus})===true;
    if(restoreFocus&&!handled){const valid=node=>node&&node!==document.body&&node.isConnected&&!node.disabled&&(!node.getClientRects||node.getClientRects().length);
      const card=document.querySelector(`[data-image="${invokedId}"]`),target=valid(invoker)?invoker:valid(card)?card:el('search');target?.focus?.({preventScroll:true});}
    invoker=null;invokedId=null;}
  // 缩放下限只防止缩到看不见。上限不再用固定倍数卡住，而是按「相对视口的放大倍数」限制：
  // 这样放大可以远远超过原来写死的 8 倍，同时又不至于让浏览器去分配无法处理的超大图层缓冲。
  const MIN_SCALE = 0.02;
  const MAX_VIEWPORT_ZOOM = 24;
  // 手机/触屏：除了总像素上限，单个方向也不超过视口的 MOBILE_VIEWPORT_ZOOM 倍。
  // 否则在大图上能放到视口宽度的几十倍，满屏只有一个色块、还要横向拖上万像素，没法用。
  const MOBILE_VIEWPORT_ZOOM = 8;
  const isCoarsePointer = () => typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
  function maxScale(image){
    // 视口尺寸拿不到时（尚未布局）退回一个保守的像素边长上限
    const edge=Math.max(stage.clientWidth||0,stage.clientHeight||0);
    const natural=Math.max(image?.naturalWidth||0,image?.naturalHeight||0);
    if(!(edge>0&&natural>0))return 8;
    let limit=Math.max(1,(edge*MAX_VIEWPORT_ZOOM)/natural);
    if(isCoarsePointer()){
      const w=image?.naturalWidth||0,h=image?.naturalHeight||0;
      // 用「显示区」尺寸而不是窗口尺寸：窗口在手机上有地址栏占位，
      // 拿它算上限会允许放得过大。
      const stageW=stage.clientWidth||edge,stageH=stage.clientHeight||edge;
      const perAxis=Math.min(
        w>0?stageW*MOBILE_VIEWPORT_ZOOM/w:Infinity,
        h>0?stageH*MOBILE_VIEWPORT_ZOOM/h:Infinity
      );
      if(Number.isFinite(perAxis)&&perAxis>0)limit=Math.min(limit,perAxis);
    }
    return Math.max(1,limit);
  }
  // 「适应」时应该用的真实倍数：只看图片原始尺寸与舞台大小，
  // 不能去读当前渲染宽度（那样在已放大时会返回放大后的倍数，导致收不回去）。
  function fitScale(){
    const size=rotatedSize();
    if(!(size.width>0&&size.height>0))return 1;
    const fitted=Math.min(stage.clientWidth/size.width,stage.clientHeight/size.height,1);
    return fitted>0&&Number.isFinite(fitted)?fitted:1;
  }
  // 当前实际生效的倍数（拖动/双击时判断用）
  function currentScale(){return scale??fittedScale();}
  function fittedScale(){
    const rendered=currentImage?.getBoundingClientRect?.().width;
    if(rendered>0&&scale===null)return rendered/rotatedSize().width;
    return fitScale();
  }
  // 直接把缩放设到目标倍数，锚定在给定点（捏合与双击用）
  // mode='fit' 时把 scale 复位为 null，走应用统一的「适应」态（标签、布局都一致）
  function zoomAt(target,point,mode){
    if(!currentImage)return;
    reveal();   // 缩放动作后让控件重新出现，别让用户找不到按钮
    const anchor=zoomAnchor(point);
    scale=mode==='fit'?null:Math.max(MIN_SCALE,Math.min(maxScale(currentImage),target));
    applyScale(anchor);
  }

  function zoom(factor,point){
    if(!currentImage)return;
    reveal();
    const base=scale??fittedScale(),next=Math.max(MIN_SCALE,Math.min(maxScale(currentImage),base*factor));
    if(next===base)return;
    const anchor=zoomAnchor(point);scale=next;applyScale(anchor);
  }
  el('lb-fit').onclick=()=>{scale=null;applyScale();};el('lb-actual').onclick=()=>{const anchor=currentImage?zoomAnchor():null;scale=1;applyScale(anchor);};
  el('lb-zoom-in').onclick=()=>zoom(1.25);el('lb-zoom-out').onclick=()=>zoom(.8);
  el('lb-rotate-left').onclick=()=>rotate(rotation-90);el('lb-rotate-right').onclick=()=>rotate(rotation+90);
  el('lb-rotation').oninput=()=>rotate(Number(el('lb-rotation').value));el('lb-rotate-reset').onclick=()=>rotate(0);
  // 角度滑块按需展开：旋转按钮在已展开时继续微调，收起时把焦点交给滑块
  el('lb-angle-toggle').onclick=()=>setAnglePanel(!anglePanelOpen,{focus:!anglePanelOpen});
  el('lb-rotate-left').addEventListener('click',()=>{if(anglePanelOpen)el('lb-rotation')?.focus?.();});
  el('lb-more')?.addEventListener('toggle',()=>{
    const more=el('lb-more');
    // 「更多」展开时收起角度滑块，并把焦点移进菜单
    if(more?.open){setAnglePanel(false);el('lb-download')?.focus?.();}
  });
  el('lb-close').onclick=()=>close();
  // 点空白处或按 Esc 收起「更多」菜单；Esc 同时也能收起角度滑块
  document.addEventListener('click',e=>{if(el('lb-more')&&!e.target.closest?.('#lb-more'))closeMore();});
  document.addEventListener('keydown',e=>{
    if(e.key!=='Escape'||!isOpen||e.defaultPrevented||e.altKey||e.ctrlKey||e.metaKey||e.shiftKey||document.querySelector('dialog[open]'))return;
    if(anglePanelOpen){setAnglePanel(false);el('lb-angle-toggle')?.focus?.();e.preventDefault();return;}
    if(el('lb-more')?.open){closeMore({focus:true});e.preventDefault();}
  });
  document.addEventListener('keydown',e=>{
    if(!isOpen||e.defaultPrevented||e.altKey||e.ctrlKey||e.metaKey||document.querySelector('dialog[open]')||e.target?.closest?.('input,textarea,select,[contenteditable="true"]'))return;
    const key=String(e.key||''),lower=key.toLowerCase();
    if((key==='+'||key==='=')&&currentImage){e.preventDefault();zoom(1.25);return;}
    if((key==='-'||key==='_')&&currentImage){e.preventDefault();zoom(.8);return;}
    if(key==='0'&&currentImage){e.preventDefault();scale=null;applyScale();reveal();return;}
    if(key==='1'&&currentImage){e.preventDefault();const anchor=zoomAnchor();scale=1;applyScale(anchor);reveal();return;}
    if(lower==='r'&&currentImage){e.preventDefault();rotate(rotation+(e.shiftKey?-90:90));reveal();return;}
    if((lower==='l'||lower==='f')&&current&&!el('lb-favorite')?.disabled){e.preventDefault();el('lb-favorite')?.onclick?.();return;}
    if(lower==='t'){e.preventDefault();el('lb-filmstrip-toggle')?.onclick?.();return;}
    if(lower==='v'){e.preventDefault();el('lb-mode-'+(viewMode==='stack'?'focus':'stack'))?.onclick?.();}
  });
  stage.addEventListener('wheel',e=>{if(!currentImage||e.deltaY===0)return;e.preventDefault();const box=stage.getBoundingClientRect();zoom(e.deltaY<0?1.2:1/1.2,{x:e.clientX-box.left,y:e.clientY-box.top});},{passive:false});
  stage.addEventListener('pointerdown',e=>{wakeTap=wakeTap||(e.pointerType==='touch'&&box.classList.contains('controls-hidden'));reveal();panned=false;if(e.target.closest?.('button,a'))return;
    pointers.set(e.pointerId,{x:e.clientX,y:e.clientY,startX:e.clientX,startY:e.clientY});
    // 两根手指：进入捏合缩放（此时放弃滑动切换与平移）
    if(pointers.size===2){
      swipe=null;pan=null;
      const [a,b]=[...pointers.values()];
      pinch={distance:Math.hypot(a.x-b.x,a.y-b.y),scale:scale??fittedScale()};
      if(pinch.distance>0)stage.setPointerCapture?.(e.pointerId);
      e.preventDefault();
      return;
    }
    if(pointers.size>2)return;
    // 单指：先按「可能滑动」跟踪；真的移动了才算滑动，没移动就是轻点/双击
    if(e.button===0&&scale===null)swipe={x:e.clientX,y:e.clientY,dx:0,dy:0,id:e.pointerId};
    else if(e.button===0){pan={x:e.clientX,y:e.clientY,left:stage.scrollLeft,top:stage.scrollTop};stage.setPointerCapture(e.pointerId);e.preventDefault();}
  });
  stage.addEventListener('pointermove',e=>{
    const tracked=pointers.get(e.pointerId);
    if(tracked){tracked.x=e.clientX;tracked.y=e.clientY;}
    // 捏合缩放：两指距离的比例就是倍数比例，锚点取两指中点
    if(pinch&&pointers.size>=2){
      const [a,b]=[...pointers.values()];
      const distance=Math.hypot(a.x-b.x,a.y-b.y);
      if(pinch.distance>0&&distance>0){
        const box=stage.getBoundingClientRect();
        zoomAt(pinch.scale*(distance/pinch.distance),{x:(a.x+b.x)/2-box.left,y:(a.y+b.y)/2-box.top});
        if(Math.abs(distance-pinch.distance)>PINCH_SLOP)panned=true;
      }
      e.preventDefault();
      return;
    }
    if(pan){const dx=e.clientX-pan.x,dy=e.clientY-pan.y;if(Math.abs(dx)+Math.abs(dy)>3)panned=true;stage.scrollLeft=pan.left-dx;stage.scrollTop=pan.top-dy;}
    else if(swipe&&e.pointerId===swipe.id){
      swipe.dx=e.clientX-swipe.x;swipe.dy=e.clientY-swipe.y;
      if(Math.abs(swipe.dx)+Math.abs(swipe.dy)>TAP_SLOP)panned=true;   // 明显移动过就不算轻点
    }
  });
  const release=e=>{
    const tracked=pointers.get(e.pointerId);
    if(!tracked)return;
    pointers.delete(e.pointerId);
    const wasPinching=Boolean(pinch);
    if(pinch){
      // 手指减少后结束捏合；还剩一根手指时回到平移
      pinch=null;
      const rest=[...pointers.values()][0];
      if(rest&&scale!==null)pan={x:rest.x,y:rest.y,left:stage.scrollLeft,top:stage.scrollTop};
    }
    if(swipe&&(e.type!=='pointermove')){const {dx,dy}=swipe;swipe=null;if(Math.abs(dx)>48&&Math.abs(dx)>Math.abs(dy)*1.35){panned=true;onStep(dx<0?'next':'previous');}}
    if(!wasPinching)pan=null;
    // 双击缩放：两次轻点、位置接近、且都没怎么移动
    if(e.type==='pointerup'&&tracked&&!panned&&!wakeTap&&!wasPinching&&pointers.size===0){
      const moved=Math.abs(e.clientX-tracked.startX)+Math.abs(e.clientY-tracked.startY);
      if(moved<=TAP_SLOP){
        const now=Date.now();
        const near=tapPoint?Math.abs(e.clientX-tapPoint.x)<=30&&Math.abs(e.clientY-tapPoint.y)<=30:false;
        if(now-tapAt<=DOUBLE_TAP_MS&&near){
          tapAt=0;tapPoint=null;ignoreTapClose=true;setTimeout(()=>{ignoreTapClose=false;},500);panned=true;
          const box=stage.getBoundingClientRect();
          const point={x:e.clientX-box.left,y:e.clientY-box.top};
          // 双击语义：未在 100% 时放大到 100%，已在 100% 时收回「适应」
          const zoomedIn=Math.abs(currentScale()-1)<=0.02;
          zoomAt(zoomedIn?fitScale():1,point,zoomedIn?'fit':'actual');
        }else{
          tapAt=now;tapPoint={x:e.clientX,y:e.clientY};
        }
      }
    }
  };
  for(const name of ['pointerup','pointercancel','lostpointercapture'])stage.addEventListener(name,release);
  stage.addEventListener('click',e=>{if(panned||ignoreTapClose)return;if(e.target===stage||e.target===host||e.target===placeholder||e.target===stack)close();});
  // 窗口尺寸变化后主图会重新缩放，叠放尺寸要跟着重算。
  // 手机上地址栏收放会改变可视高度（visualViewport），也要一并重算，
  // 否则「适应」是按旧高度算的，图会偏大或偏小、还可能露不全。
  const relayout=()=>{if(!isOpen)return;if(scale===null){applyStack();syncPedestal();}else applyScale();};
  if(typeof ResizeObserver==='function')new ResizeObserver(relayout).observe(stage);
  window.addEventListener('resize',relayout);
  window.visualViewport?.addEventListener('resize',relayout);
  window.visualViewport?.addEventListener('scroll',relayout);
  return {show,open,close,clear,syncPedestal,setNeighbors(next){neighbors=next||null;renderStack();},dismissFailure(id){if(failed?.id===id){failed=null;el('lb-status').textContent='';}},get current(){return current;},get loading(){return Boolean(candidate);},get isOpen(){return isOpen;}};
}

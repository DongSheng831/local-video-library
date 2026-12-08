import {api,initSession} from './api.js';
import {escapeHtml,bytes,toast} from './ui.js';
import {createImageViewer} from './image-viewer.js';
import {setupImageUploads} from './image-upload.js';
import {aspectOf,applyJustifiedLayout} from './image-layout.js';

export function setupImageGallery(){
  const el=id=>document.getElementById(id);
  const PAGE_SIZE=60;
  const densityTargets={compact:[140,165,190],comfortable:[190,225,270],large:[260,320,390]};
  let density='comfortable';
  try{const saved=globalThis.localStorage?.getItem('yingku.imageDensity');if(Object.hasOwn(densityTargets,saved))density=saved;}catch{}
  const densityButtons=el('density-controls')?.querySelectorAll('[data-density]')||[];
  const mobileDensityButtons=el('img-sheet-density')?.querySelectorAll?.('[data-mobile-density]')||[];
  const thumbGrid=el('thumbnails');
  if(thumbGrid)thumbGrid.classList?.add?.('is-showcase');
  function renderDensity(){
    for(const button of densityButtons)button.setAttribute?.('aria-pressed',String(button.dataset?.density===density));
    for(const button of mobileDensityButtons)button.setAttribute?.('aria-pressed',String(button.dataset?.mobileDensity===density));
    if(thumbGrid?.dataset)thumbGrid.dataset.density=density;
  }
  function setDensity(next){
    if(!Object.hasOwn(densityTargets,next))return;
    density=next;try{globalThis.localStorage?.setItem('yingku.imageDensity',density);}catch{}
    renderDensity();relayout();
  }
  for(const button of densityButtons)button.onclick=()=>setDensity(button.dataset.density);
  for(const button of mobileDensityButtons)button.onclick=()=>setDensity(button.dataset.mobileDensity);
  renderDensity();

  // 展台底色（暗金聚光 / 柔灰 / 纯白）与灯箱背景（聚光台 / 柔灰 / 纯白 / 透明格）
  const STAGE_THEMES=new Set(['spotlight','gray','white']);
  const LB_BGS=new Set(['spotlight','gray','white','checker']);
  const LB_BG_ORDER=['spotlight','gray','white','checker'];
  const LB_BG_LABELS={spotlight:'深黑',gray:'柔灰',white:'纯白',checker:'透明格'};
  let stageTheme='spotlight',lbBg='spotlight';
  try{
    const st=globalThis.localStorage?.getItem('yingku.imageStageTheme');if(STAGE_THEMES.has(st))stageTheme=st;
    const lb=globalThis.localStorage?.getItem('yingku.imageLbBg');if(LB_BGS.has(lb))lbBg=lb;
  }catch{}
  function applyStageTheme(next,persist=true){
    if(!STAGE_THEMES.has(next))return;
    stageTheme=next;
    if(document.body?.dataset)document.body.dataset.stageTheme=stageTheme;
    for(const b of el('stage-theme-controls')?.querySelectorAll?.('[data-stage-theme]')||[]){
      b.setAttribute?.('aria-pressed',String(b.dataset?.stageTheme===stageTheme));
    }
    for(const b of el('img-sheet-theme')?.querySelectorAll?.('[data-mobile-stage-theme]')||[]){
      b.setAttribute?.('aria-pressed',String(b.dataset?.mobileStageTheme===stageTheme));
    }
    if(persist){try{globalThis.localStorage?.setItem('yingku.imageStageTheme',stageTheme);}catch{}}
  }
  function applyLbBg(next,persist=true){
    if(!LB_BGS.has(next))return;
    lbBg=next;
    if(el('lightbox')?.dataset)el('lightbox').dataset.lbBg=lbBg;
    for(const b of el('lb-bg-controls')?.querySelectorAll?.('[data-lb-bg]')||[]){
      b.setAttribute?.('aria-pressed',String(b.dataset?.lbBg===lbBg));
    }
    if(el('lb-mob-bg'))el('lb-mob-bg').textContent=LB_BG_LABELS[lbBg]||'底色';
    viewer?.syncPedestal?.();
    if(persist){try{globalThis.localStorage?.setItem('yingku.imageLbBg',lbBg);}catch{}}
  }
  let viewer;
  applyStageTheme(stageTheme,false);
  applyLbBg(lbBg,false);
  for(const b of el('stage-theme-controls')?.querySelectorAll?.('[data-stage-theme]')||[]){
    b.onclick=()=>{applyStageTheme(b.dataset.stageTheme);applyLbBg(b.dataset.stageTheme);};
  }
  for(const b of el('img-sheet-theme')?.querySelectorAll?.('[data-mobile-stage-theme]')||[]){
    b.onclick=()=>{applyStageTheme(b.dataset.mobileStageTheme);applyLbBg(b.dataset.mobileStageTheme);};
  }
  for(const b of el('lb-bg-controls')?.querySelectorAll?.('[data-lb-bg]')||[]){
    b.onclick=()=>applyLbBg(b.dataset.lbBg);
  }
  if(el('lb-mob-bg'))el('lb-mob-bg').onclick=()=>{
    const idx=LB_BG_ORDER.indexOf(lbBg);
    applyLbBg(LB_BG_ORDER[(idx+1)%LB_BG_ORDER.length]);
  };

  let q='',sort='newest',view='all',page=1,total=0,favTotal=0,hasMore=false,loadingMore=false,loadedItems=new Map();
  let listRevision=0,neighborRevision=0,neighbors=null,filterRevision=0,deleteTarget=null,searchTimer;
  let splitItems=[],splitIndex=0,splitWheelAt=0;
  const params=()=>new URLSearchParams({q,sort,view,limit:String(PAGE_SIZE)});
  let selectionScope=null;
  viewer=createImageViewer({onChange:row=>{selectionScope=filterRevision;void selected(row,true);},onDeleteRequest:row=>openDelete(row),onStep:direction=>void step(direction),onFilmstripToggle:open=>{if(open)hydrateFilmstrip();},onClose:(row,{restoreFocus=true}={})=>{
    highlight();
    if(!restoreFocus||!row||selectionScope!==filterRevision||loadedItems.get(row.id)?.state!=='ready')return false;
    const card=el('thumbnails').querySelector(`[data-image="${row.id}"]`),rect=card?.getBoundingClientRect();
    if(!card?.isConnected||card.hidden||card.disabled||!(rect?.width>0&&rect?.height>0))return false;
    card.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'});card.focus({preventScroll:true});
    if(typeof matchMedia!=='function'||!matchMedia('(prefers-reduced-motion: reduce)').matches)card.animate?.([{outline:'3px solid #ff947a',outlineOffset:'4px'},{outline:'3px solid transparent',outlineOffset:'4px'}],{duration:1000});
    return true;
  }});
  function navDisabled(){el('lb-prev').disabled=!neighbors?.previous;el('lb-next').disabled=!neighbors?.next;}
  // 图片按自己的宽高比排版并铺满整行，不再裁成统一方块
  function relayout(){applyJustifiedLayout(el('thumbnails'),{target:layoutTarget()});}
  function layoutTarget(){const w=typeof window!=='undefined'?(window.innerWidth||0):0;return densityTargets[density][w<=720?0:w<=1050?1:2];}
  function highlight(){
    el('thumbnails').querySelectorAll('[data-image]').forEach(b=>{const active=b.dataset.image===viewer.current?.id;b.classList.toggle('active',active);b.setAttribute?.('aria-pressed',String(active));});
    el('lb-filmstrip').querySelectorAll('[data-film]').forEach(b=>{const active=b.dataset.film===viewer.current?.id;b.classList.toggle('active',active);if(active)b.setAttribute?.('aria-current','true');else b.removeAttribute?.('aria-current');});
    el('lb-filmstrip').querySelector?.('.active')?.scrollIntoView?.({block:'nearest',inline:'center'});
  }
  function cardMarkup(row){
    const fav=Boolean(row.favorite);
    return `<button class="thumbnail" data-image="${row.id}" data-ratio="${aspectOf(row.width,row.height)}" aria-label="观看 ${escapeHtml(row.title)}" aria-pressed="false"><span class="thumb-fav${fav?' is-favorite':''}" data-fav-image="${row.id}" role="button" tabindex="-1" aria-label="${fav?'取消收藏':'收藏'}" title="${fav?'取消收藏':'收藏'}">${fav?'♥':'♡'}</span><span class="thumb-picture">${row.thumbType?`<img src="/image-thumbnails/${row.id}?v=${row.thumbVersion}" alt="" loading="lazy" decoding="async">`:'▧'}</span><span class="thumb-title">${escapeHtml(row.title)}</span>${row.state==='deleting'?'<span class="thumb-state">删除未完成，点击重试</span>':''}</button>`;
  }
  function isMobileGallery(){
    if(typeof window!=='undefined'){
      if(window.innerWidth>0&&window.innerWidth<=820)return true;
      if(typeof window.matchMedia==='function'&&window.matchMedia('(max-width: 820px), (pointer: coarse)').matches)return true;
    }
    const st=el('split-stage');
    if(st&&(st.hidden||(typeof getComputedStyle==='function'&&getComputedStyle(st).display==='none')))return true;
    return false;
  }
  function renderViewButtons(){
    for(const btn of [el('img-view-all'),el('img-view-fav'),el('img-mob-view-all'),el('img-mob-view-fav')]){
      if(btn)btn.setAttribute?.('aria-pressed',String(btn.dataset?.imgView===view));
    }
    if(el('img-fav-count'))el('img-fav-count').textContent=String(favTotal);
    if(el('img-mob-fav-count'))el('img-mob-fav-count').textContent=String(favTotal);
    const dock=el('img-mobile-dock');
    if(dock){
      dock.style?.setProperty?.('--dock-idx','1');
      for(const item of dock.querySelectorAll?.('[data-img-dock-view]')||[]){
        item.classList?.toggle?.('active',item.dataset?.imgDockView==='all');
      }
    }
  }
  function syncLbFavorite(row){
    const btn=el('lb-favorite');
    const fav=Boolean(row?.favorite);
    if(btn){
      btn.classList?.toggle?.('is-favorite',fav);
      btn.setAttribute?.('aria-pressed',String(fav));
      btn.textContent=fav?'♥':'♡';
      btn.title=fav?'取消收藏（L / F）':'收藏（L / F）';
    }
    const mob=el('lb-mob-fav');
    if(mob){
      mob.classList?.toggle?.('is-favorite',fav);
      mob.setAttribute?.('aria-pressed',String(fav));
      mob.textContent=fav?'♥ 已藏':'♡ 收藏';
    }
  }
  function syncSplitFavorite(row){
    const btn=el('split-fav');
    if(!btn)return;
    const fav=Boolean(row?.favorite);
    btn.classList?.toggle?.('is-favorite',fav);
    btn.setAttribute?.('aria-pressed',String(fav));
    btn.textContent=fav?'♥ 已收藏':'♡ 收藏';
    btn.title=fav?'取消收藏（L / F）':'收藏（L / F）';
  }
  function renderSplitStage(animate=false,scrollThumb=false){
    const stage=el('split-stage');
    if(!stage)return;
    const prevId=splitItems[splitIndex]?.id||null;
    splitItems=[...loadedItems.values()].filter(r=>r.state==='ready');
    if(!splitItems.length){
      stage.hidden=true;
      return;
    }
    if(prevId){
      const found=splitItems.findIndex(r=>r.id===prevId);
      if(found>=0)splitIndex=found;
    }
    if(splitIndex>=splitItems.length)splitIndex=0;
    if(splitIndex<0)splitIndex=splitItems.length-1;
    const cur=splitItems[splitIndex];
    stage.hidden=false;
    const img=el('split-stage-img');
    const ver=Number(cur.thumbVersion)||0;
    const fullSrc=ver?`/image-media/${cur.id}?v=${ver}`:`/image-media/${cur.id}`;
    if(img){img.src=fullSrc;img.hidden=false;}
    if(animate){
      stage.classList.remove('is-switching');
      void stage.offsetWidth;
      stage.classList.add('is-switching');
    }
    if(el('split-counter'))el('split-counter').textContent=`${splitIndex+1} / ${total||splitItems.length}`;
    syncSplitFavorite(cur);
    el('thumbnails')?.querySelectorAll?.('[data-image]')?.forEach?.(btn=>{
      const on=btn.dataset.image===cur.id;
      btn.classList?.toggle?.('is-split-active',on);
    });
    if(scrollThumb){
      el('thumbnails')?.querySelector?.('.is-split-active')?.scrollIntoView?.({block:'nearest',behavior:'smooth'});
    }
  }
  function selectSplitById(id,animate=true){
    const idx=splitItems.findIndex(r=>r.id===id);
    if(idx<0)return false;
    splitIndex=idx;
    renderSplitStage(animate,false);
    return true;
  }
  function stepSplit(delta){
    if(splitItems.length<2)return;
    splitIndex=(splitIndex+delta+splitItems.length)%splitItems.length;
    renderSplitStage(true,true);
  }
  async function toggleImageFavorite(id){
    const row=loadedItems.get(id)||(viewer.current?.id===id?viewer.current:null);
    if(!row)return;
    const prev=Boolean(row.favorite),next=!prev;
    const cardBtn=el('thumbnails')?.querySelector?.(`[data-fav-image="${id}"]`);
    const applyFavorite=fav=>{
      row.favorite=fav;
      favTotal=Math.max(0,favTotal+(fav?1:-1));
      renderViewButtons();
      if(cardBtn){cardBtn.classList?.toggle?.('is-favorite',fav);cardBtn.textContent=fav?'♥':'♡';}
      if(viewer.current?.id===id){viewer.current.favorite=fav;syncLbFavorite(viewer.current);}
      if(splitItems[splitIndex]?.id===id)syncSplitFavorite(row);
    };
    applyFavorite(next);
    try{
      await api(`/api/images/${encodeURIComponent(id)}`,'PATCH',{favorite:next});
      if(view==='favorites'&&!next)await refresh(false);
    }catch(err){
      applyFavorite(prev);
      toast(err?.message||'收藏操作失败',true);
    }
  }
  function shuffleLoadedCards(){
    const grid=el('thumbnails');
    if(!grid)return;
    const cards=[...grid.querySelectorAll('.thumbnail')];
    if(cards.length<2){toast('当前图片太少，无需洗牌');return;}
    for(let i=cards.length-1;i>0;i--){
      const j=Math.floor(Math.random()*(i+1));
      [cards[i],cards[j]]=[cards[j],cards[i]];
    }
    const reordered=new Map();
    grid.replaceChildren();
    for(const c of cards){
      grid.append(c);
      const item=loadedItems.get(c.dataset.image);
      if(item)reordered.set(item.id,item);
    }
    if(reordered.size===loadedItems.size)loadedItems=reordered;
    splitIndex=0;
    relayout();
    renderSplitStage(true,false);
    toast('已随机打乱画册顺序');
  }
  function hydrateFilmstrip(){
    const filmstrip=el('lb-filmstrip');
    for(const img of filmstrip?.querySelectorAll?.('img[data-src]')||[]){
      const src=img.dataset?.src??img.getAttribute?.('data-src');
      if(src){img.src=src;img.removeAttribute?.('data-src');}
    }
  }
  el('thumbnails').onclick=e=>{
    const favEl=e?.target?.closest?.('[data-fav-image]');
    if(favEl){e.stopPropagation?.();e.preventDefault?.();void toggleImageFavorite(favEl.dataset.favImage);return;}
    const button=e?.target?.closest?.('[data-image]');
    const row=button&&loadedItems.get(button.dataset.image);
    if(!row)return;
    if(!isMobileGallery()&&el('split-stage')&&row.state==='ready'){
      if(splitItems[splitIndex]?.id===row.id){void choose(row);return;}
      selectSplitById(row.id,true);
      return;
    }
    void choose(row);
  };
  el('lb-filmstrip').onclick=e=>{
    const button=e?.target?.closest?.('[data-film]');
    const row=button&&loadedItems.get(button.dataset.film);
    if(row)void choose(row);
  };
  // 滚动加载：新一页只追加卡片，不重建已显示的内容，避免滚动位置跳动
  function appendCards(items){
    const grid=el('thumbnails');
    const filmstrip=el('lb-filmstrip');
    const filmAttr=filmstrip.hidden?'data-src':'src';
    for(const row of items)loadedItems.set(row.id,row);
    grid.insertAdjacentHTML('beforeend',items.map(cardMarkup).join(''));
    filmstrip.insertAdjacentHTML('beforeend',items.map(row=>`<button class="filmstrip-item" data-film="${row.id}" title="${escapeHtml(row.title)}" aria-label="预览 ${escapeHtml(row.title)}"><span class="thumb-picture">${row.thumbType?`<img ${filmAttr}="/image-thumbnails/${row.id}?v=${row.thumbVersion}" alt="" loading="lazy" decoding="async">`:'▧'}</span></button>`).join(''));
  }
  function renderLoadState(){
    const status=el('load-status'),more=el('load-more');
    if(!status)return;
    more.hidden=!hasMore;
    more.disabled=loadingMore;
    more.textContent=loadingMore?'正在加载…':'加载更多';
    status.textContent=total===0?'':`已显示 ${loadedItems.size} / ${total} 张`+(hasMore?'':' · 已到底');
  }
  async function selected(row){syncLbFavorite(row);const revision=++neighborRevision,scope=filterRevision;neighbors=null;navDisabled();el('lb-counter').textContent='正在定位图片…';highlight();
    try{const result=await api(`/api/images/${row.id}/neighbors?${params()}`);if(revision!==neighborRevision||scope!==filterRevision||viewer.current?.id!==row.id)return;
      neighbors=result;viewer.setNeighbors(result);navDisabled();el('lb-counter').textContent=`${result.position} / ${result.total}`;
      highlight();
    }catch(error){if(revision===neighborRevision){el('lb-counter').textContent=error.message;toast(error.message,true);}}
  }
  async function choose(row){if(row.state==='deleting'){deleteTarget=row;openDelete(row);return;}await viewer.open(row);}
  function openDelete(row){deleteTarget=row;el('delete-title').textContent=row.title;el('delete-dialog').showModal();}
  // 首屏：重置为第一页并替换列表
  async function refresh(autoSelect=true){
    const revision=++listRevision,scope=filterRevision,p=new URLSearchParams(params());p.set('page','1');
    try{
      const [list,library]=await Promise.all([api('/api/images?'+p),api('/api/image-library')]);if(revision!==listRevision||scope!==filterRevision)return;
      page=list.page;total=list.total;favTotal=Number(library.stats.favorites)||0;hasMore=list.page<list.pages;
      renderViewButtons();
      loadedItems=new Map();el('thumbnails').replaceChildren();el('lb-filmstrip').replaceChildren();
      el('stats').textContent=`${library.stats.total} 张人像 · ${bytes(library.stats.bytes)} · 纯本地离线`;
      if(el('img-mobile-count'))el('img-mobile-count').textContent=`${list.total} 张`;
      appendCards(list.items);relayout();
      const warnings=library.warnings.length?`有 ${library.warnings.length} 项文件恢复未完成；请重启后重试或检查磁盘。`:'';
      el('grid-empty').hidden=list.total!==0||Boolean(q);
      el('list-message').textContent=list.total?warnings:q?'没有匹配的图片，试试其他关键词。':'';
      renderLoadState();highlight();renderSplitStage();
      if(viewer.current && autoSelect){void selected(viewer.current);}
      return list;
    }catch(error){if(revision!==listRevision)return;el('list-message').textContent=error.status===404?'图片功能需要重启映库：先停止，再重新启动。':error.message;throw error;}
  }
  // 下滑触底：追加下一页
  async function loadMore(){
    if(!hasMore||loadingMore)return;
    const revision=listRevision,scope=filterRevision,target=page+1;
    loadingMore=true;renderLoadState();
    try{
      const p=new URLSearchParams(params());p.set('page',String(target));
      const list=await api('/api/images?'+p);
      if(revision!==listRevision||scope!==filterRevision)return;
      page=list.page;total=list.total;hasMore=list.page<list.pages;
      appendCards(list.items);relayout();
      renderLoadState();renderSplitStage();
      if(viewer.current){void selected(viewer.current,false);}
    }catch(error){
      if(revision===listRevision)toast(error.message,true);
    }finally{
      loadingMore=false;renderLoadState();
    }
  }
  function syncSearchClear(){const btn=el('search-clear');if(btn)btn.hidden=!(el('search')?.value);}
  syncSearchClear();
  function changeFilter(){q=el('search').value.trim();sort=el('sort').value;page=1;filterRevision++;neighborRevision++;neighbors=null;viewer.close({restoreFocus:false});navDisabled();el('lb-counter').textContent='';void refresh().catch(e=>toast(e.message,true));}
  el('search').oninput=()=>{syncSearchClear();clearTimeout(searchTimer); // Invalidate in-flight responses as soon as the query changes.
    q=el('search').value.trim();page=1;filterRevision++;neighborRevision++;listRevision++;neighbors=null;viewer.close({restoreFocus:false});navDisabled();searchTimer=setTimeout(changeFilter,220);};
  if(el('search-clear'))el('search-clear').onclick=()=>{clearTimeout(searchTimer);el('search').value='';syncSearchClear();changeFilter();el('search').focus?.();};
  el('sort').onchange=()=>{clearTimeout(searchTimer);if(el('img-sheet-sort'))el('img-sheet-sort').value=el('sort').value;changeFilter();};
  if(el('img-sheet-sort')){
    el('img-sheet-sort').value=el('sort').value;
    el('img-sheet-sort').onchange=()=>{clearTimeout(searchTimer);el('sort').value=el('img-sheet-sort').value;closeMobileSheet();changeFilter();};
  }
  let sheetCloseTimer=0;
  function openMobileSheet(){
    const sheet=el('img-mobile-sheet');
    if(!sheet)return;
    clearTimeout(sheetCloseTimer);
    sheet.hidden=false;
    sheet.classList?.remove?.('is-closing');
    document.body?.classList?.add?.('img-sheet-open');
    el('img-mobile-more')?.setAttribute?.('aria-expanded','true');
    requestAnimationFrame(()=>sheet.classList?.add?.('is-open'));
  }
  function closeMobileSheet(){
    const sheet=el('img-mobile-sheet');
    if(!sheet||sheet.hidden)return;
    sheet.classList?.remove?.('is-open');
    sheet.classList?.add?.('is-closing');
    document.body?.classList?.remove?.('img-sheet-open');
    el('img-mobile-more')?.setAttribute?.('aria-expanded','false');
    clearTimeout(sheetCloseTimer);
    sheetCloseTimer=setTimeout(()=>{sheet.hidden=true;sheet.classList?.remove?.('is-closing');},210);
  }
  if(el('img-mobile-more'))el('img-mobile-more').onclick=()=>{
    const sheet=el('img-mobile-sheet');
    if(sheet&&!sheet.hidden)closeMobileSheet();else openMobileSheet();
  };
  if(el('img-mobile-sheet')&&typeof el('img-mobile-sheet').addEventListener==='function'){
    el('img-mobile-sheet').addEventListener('click',e=>{
      if(e.target===el('img-mobile-sheet'))closeMobileSheet();
    });
  }
  // 底部抽屉向下拖拽关闭手势（下滑超过 70px 关闭，否则回弹）
  const sheetPanel=el('img-sheet-panel');
  if(sheetPanel&&typeof sheetPanel.addEventListener==='function'){
    let drag=null;
    sheetPanel.addEventListener('pointerdown',e=>{
      if(e.pointerType==='mouse'&&e.button!==0)return;
      if(e.target?.closest?.('select,input,textarea'))return;
      if(sheetPanel.scrollTop>0)return;
      drag={id:e.pointerId,y0:e.clientY,dy:0};
      sheetPanel.style.transition='none';
    });
    sheetPanel.addEventListener('pointermove',e=>{
      if(!drag||e.pointerId!==drag.id)return;
      const dy=Math.max(0,e.clientY-drag.y0);
      drag.dy=dy;
      if(dy>4)sheetPanel.style.transform=`translateY(${dy}px)`;
    });
    const endDrag=e=>{
      if(!drag||e.pointerId!==drag.id)return;
      const dy=drag.dy;
      drag=null;
      sheetPanel.style.transition='';
      sheetPanel.style.transform='';
      if(dy>70)closeMobileSheet();
    };
    sheetPanel.addEventListener('pointerup',endDrag);
    sheetPanel.addEventListener('pointercancel',endDrag);
  }
  if(el('img-sheet-shuffle'))el('img-sheet-shuffle').onclick=()=>{closeMobileSheet();shuffleLoadedCards();};
  if(el('img-sheet-upload'))el('img-sheet-upload').onclick=()=>{closeMobileSheet();el('upload-button')?.click?.();};
  for(const item of el('img-mobile-dock')?.querySelectorAll?.('[data-img-dock-view]')||[]){
    item.onclick=()=>{
      const next=item.dataset.imgDockView;
      if(!next||view===next)return;
      view=next;renderViewButtons();changeFilter();
    };
  }
  async function step(direction){if(viewer.loading)return;const row=neighbors?.[direction];if(row)await choose(row);}
  el('lb-prev').onclick=()=>void step('previous');el('lb-next').onclick=()=>void step('next');
  document.addEventListener('keydown',e=>{if(e.defaultPrevented||document.querySelector('dialog[open]'))return;
    const key=String(e.key||''),lower=key.toLowerCase();
    if(!viewer.isOpen){
      if((e.ctrlKey||e.metaKey)&&lower==='k'){e.preventDefault();el('search')?.focus?.();el('search')?.select?.();return;}
      if(key==='/'&&!e.ctrlKey&&!e.metaKey&&!e.altKey&&!e.target?.closest?.('input,textarea,select,[contenteditable="true"]')){e.preventDefault();el('search')?.focus?.();el('search')?.select?.();return;}
      if(key==='Escape'&&el('img-mobile-sheet')&&!el('img-mobile-sheet').hidden){e.preventDefault();closeMobileSheet();return;}
      if(key==='Escape'&&document.activeElement===el('search')&&el('search')?.value){e.preventDefault();clearTimeout(searchTimer);el('search').value='';syncSearchClear();changeFilter();return;}
      const splitStage=el('split-stage'),splitCur=splitStage&&!splitStage.hidden?splitItems[splitIndex]:null;
      if(splitCur&&!e.ctrlKey&&!e.metaKey&&!e.altKey&&!e.shiftKey&&!e.target?.closest?.('input,textarea,select,[contenteditable="true"]')){
        if(key==='ArrowLeft'||key==='ArrowRight'){e.preventDefault();stepSplit(key==='ArrowLeft'?-1:1);return;}
        if(lower==='l'||lower==='f'){e.preventDefault();void toggleImageFavorite(splitCur.id);return;}
        if(key==='Delete'){e.preventDefault();openDelete(splitCur);return;}
        if(key==='Enter'&&!e.target?.closest?.('button,a,summary,[role="button"]')){e.preventDefault();void choose(splitCur);return;}
      }
      return;
    }
    if(e.altKey||e.ctrlKey||e.metaKey||e.shiftKey||e.target?.closest?.('input,textarea,select,[contenteditable="true"]'))return;
    if(key==='Escape'){viewer.close();return;}
    if(key==='ArrowLeft'||key==='ArrowRight'){e.preventDefault();void step(key==='ArrowLeft'?'previous':'next');}
  });
  el('lb-delete').onclick=()=>{if(viewer.current)openDelete(viewer.current);};
  if(typeof HTMLButtonElement==='undefined'||!('commandForElement' in HTMLButtonElement.prototype)){
    el('cancel-delete').onclick=()=>el('delete-dialog').close();
  }
  if(typeof HTMLDialogElement!=='undefined'&&!('closedBy' in HTMLDialogElement.prototype)){
    for(const dlg of document.querySelectorAll?.('dialog[closedby="any"]')||[]){
      let downOutside=false;
      const isOutside=e=>{const r=dlg.getBoundingClientRect();return e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom;};
      dlg.addEventListener?.('pointerdown',e=>{downOutside=dlg.open&&e.target===dlg&&isOutside(e);});
      dlg.addEventListener?.('pointerup',e=>{if(downOutside&&dlg.open&&e.target===dlg&&isOutside(e))dlg.close();downOutside=false;});
    }
  }
  if(el('img-view-all'))el('img-view-all').onclick=()=>{if(view==='all')return;view='all';renderViewButtons();changeFilter();};
  if(el('img-view-fav'))el('img-view-fav').onclick=()=>{if(view==='favorites')return;view='favorites';renderViewButtons();changeFilter();};
  if(el('img-mob-view-all'))el('img-mob-view-all').onclick=()=>{if(view==='all')return;view='all';renderViewButtons();changeFilter();};
  if(el('img-mob-view-fav'))el('img-mob-view-fav').onclick=()=>{if(view==='favorites')return;view='favorites';renderViewButtons();changeFilter();};
  if(el('img-shuffle'))el('img-shuffle').onclick=shuffleLoadedCards;
  if(el('lb-favorite'))el('lb-favorite').onclick=()=>{if(viewer.current)void toggleImageFavorite(viewer.current.id);};
  if(el('lb-mob-fav'))el('lb-mob-fav').onclick=()=>{if(viewer.current)void toggleImageFavorite(viewer.current.id);};
  // 左右双联主舞台交互：点击左侧破框卡片进全屏大图、滚轮/左右键切换、直接收藏
  if(el('split-stage')&&typeof el('split-stage').addEventListener==='function'){
    el('split-stage').addEventListener('wheel',e=>{
      if(viewer.isOpen||splitItems.length<2||Math.abs(e.deltaY)<12)return;
      const now=Date.now();
      if(now-splitWheelAt<220)return;
      splitWheelAt=now;
      e.preventDefault();
      stepSplit(e.deltaY>0?1:-1);
    },{passive:false});
  }
  if(el('split-card-wrap')){
    el('split-card-wrap').onclick=()=>{const cur=splitItems[splitIndex];if(cur)void choose(cur);};
    el('split-card-wrap').onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();const cur=splitItems[splitIndex];if(cur)void choose(cur);}};
  }
  if(el('split-prev'))el('split-prev').onclick=()=>stepSplit(-1);
  if(el('split-next'))el('split-next').onclick=()=>stepSplit(1);
  if(el('split-fav'))el('split-fav').onclick=()=>{const cur=splitItems[splitIndex];if(cur)void toggleImageFavorite(cur.id);};
  if(el('split-open-lb'))el('split-open-lb').onclick=()=>{const cur=splitItems[splitIndex];if(cur)void choose(cur);};
  el('confirm-delete').onclick=async()=>{if(!deleteTarget)return;const row=deleteTarget;el('confirm-delete').disabled=true;
    try{let next=null,returnToLibrary=false;if(viewer.current?.id===row.id){const n=await api(`/api/images/${row.id}/neighbors?${params()}`);next=n.next||n.previous;}
      await api('/api/images/'+row.id,'DELETE');viewer.dismissFailure(row.id);el('delete-dialog').close();deleteTarget=null;
      if(viewer.current?.id===row.id){viewer.close({restoreFocus:false});neighborRevision++;neighbors=null;navDisabled();el('lb-counter').textContent='';if(next)await choose(next);else returnToLibrary=true;}
      await refresh();if(returnToLibrary)el('search').focus?.({preventScroll:true});toast('图片已删除');
    }catch(error){toast(error.message,true);await refresh(false).catch(()=>{});}finally{el('confirm-delete').disabled=false;}
  };
  el('load-more').onclick=()=>void loadMore();
  // 触底自动加载；在右侧双联滚动容器内同样生效
  const browserEl=el('split-browser');
  if(typeof IntersectionObserver==='function'){
    const observer=new IntersectionObserver(entries=>{if(entries.some(entry=>entry.isIntersecting))void loadMore();},{root:isMobileGallery()?null:(browserEl||null),rootMargin:'600px 0px'});
    observer.observe(el('load-sentinel'));
  }else{
    window.addEventListener('scroll',()=>{const sentinel=el('load-sentinel');if(sentinel&&sentinel.getBoundingClientRect().top<window.innerHeight+600)void loadMore();},{passive:true});
  }
  window.addEventListener('pagehide',()=>viewer.clear());
  function syncBackToTop(){
    const btn=el('back-to-top');
    const y=Math.max(Number(window.scrollY)||0,Number(browserEl?.scrollTop)||0);
    if(btn)btn.hidden=y<480;
  }
  window.addEventListener('scroll',syncBackToTop,{passive:true});
  if(typeof browserEl?.addEventListener==='function')browserEl.addEventListener('scroll',syncBackToTop,{passive:true});
  syncBackToTop();
  if(el('back-to-top'))el('back-to-top').onclick=()=>{
    const behavior=window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches?'auto':'smooth';
    if(browserEl&&browserEl.scrollTop>0)browserEl.scrollTo?.({top:0,behavior});
    window.scrollTo?.({top:0,behavior});
  };
  // 窗口尺寸变化时重新分行；ResizeObserver 不可用时退回窗口 resize 事件
  if(typeof ResizeObserver==='function'){let frame=0;const observer=new ResizeObserver(()=>{cancelAnimationFrame(frame);frame=requestAnimationFrame(relayout);});observer.observe(el('thumbnails'));}
  else window.addEventListener('resize',relayout);
  return {refresh,viewer,relayout,loadMore};
}
initSession().then(async()=>{const gallery=setupImageGallery();setupImageUploads({refresh:gallery.refresh});await gallery.refresh();}).catch(error=>{document.getElementById('list-message').textContent=error.message;toast(error.message,true);});

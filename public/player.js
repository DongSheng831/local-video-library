import {api} from './api.js';
import {icon,escapeHtml,duration,bytes,toast} from './ui.js';

export function setupPlayer({refresh,edit,onTagClick=null,onOpen=null}) {
  const dialog=document.getElementById('player-dialog'),video=document.getElementById('main-video'),error=document.getElementById('player-error');
  const playerDialog=dialog;
  const RATES=[0.5,0.75,1,1.25,1.5,2];
  const RATE_KEY='yingku.player.rate',AUTO_KEY='yingku.player.autoNext',LOOP_KEY='yingku.player.loop',SIDEBAR_KEY='yingku.player.sidebarCollapsed';
  let current=null,currentGroupName='正在观看',lastSaved=0,loading=false,saveChain=Promise.resolve(),revision=0,playlist=[],osdTimer=null,immersiveMode=false,immersiveQueue=null,immersiveIdleTimer=null;
  function wakeImmersiveControls(){
    clearTimeout(immersiveIdleTimer);immersiveIdleTimer=null;
    dialog.classList?.remove?.('is-immersive-idle');
    if(immersiveMode&&dialog.open&&!video.paused){
      immersiveIdleTimer=setTimeout(()=>dialog.classList?.add?.('is-immersive-idle'),2200);
    }
  }
  function readPref(key){try{return globalThis.localStorage?.getItem(key)??null;}catch{return null;}}
  function writePref(key,val){try{globalThis.localStorage?.setItem(key,String(val));}catch{}}
  let preferredRate=Number(readPref(RATE_KEY));
  if(!RATES.includes(preferredRate))preferredRate=1;
  let loopMode=readPref(LOOP_KEY)==='1';
  let autoNext=!loopMode&&readPref(AUTO_KEY)==='1';
  let sidebarCollapsed=readPref(SIDEBAR_KEY)==='1';
  const rateSelect=document.getElementById('playback-rate');
  const sidebarToggleBtn=document.getElementById('player-sidebar-toggle');
  const shortcutsBtn=document.getElementById('player-shortcuts-btn');
  const shortcutsPop=document.getElementById('player-shortcuts-pop');
  function syncSidebarState(){
    dialog.classList?.toggle?.('is-sidebar-collapsed',sidebarCollapsed);
    if(sidebarToggleBtn){
      sidebarToggleBtn.setAttribute?.('aria-pressed',String(!sidebarCollapsed));
      sidebarToggleBtn.setAttribute?.('aria-label',sidebarCollapsed?'展开同组影片列表':'收起同组影片列表');
      sidebarToggleBtn.title=sidebarCollapsed?'展开同组影片列表（T）':'收起同组影片列表进入宽幕（T）';
    }
  }
  function toggleSidebar({osd=true}={}){
    sidebarCollapsed=!sidebarCollapsed;
    writePref(SIDEBAR_KEY,sidebarCollapsed?'1':'0');
    syncSidebarState();
    if(osd)showOsd(sidebarCollapsed?'已切换宽幕模式':'已展开同组影片列表');
  }
  function setShortcutsOpen(open){
    const next=Boolean(open);
    if(shortcutsPop)shortcutsPop.hidden=!next;
    shortcutsBtn?.setAttribute?.('aria-expanded',String(next));
  }
  function syncRateControls(){
    if(rateSelect){
      rateSelect.value=String(preferredRate);
      rateSelect.classList?.toggle?.('is-fast',preferredRate!==1);
      rateSelect.closest?.('.player-rate-field')?.classList?.toggle?.('is-fast',preferredRate!==1);
    }
    const imRate=document.getElementById('player-immersive-rate');
    if(imRate){
      imRate.textContent=`${preferredRate}×`;
      imRate.setAttribute?.('aria-label',`播放倍速 ${preferredRate}×`);
      imRate.title=`播放倍速 ${preferredRate}×（[ / ] 调节，1 重置）`;
      imRate.classList?.toggle?.('is-fast',preferredRate!==1);
    }
  }
  function applyPreferredRate(nextRate,{osd=true}={}){
    preferredRate=RATES.includes(nextRate)?nextRate:1;
    writePref(RATE_KEY,preferredRate);
    video.playbackRate=preferredRate;
    syncRateControls();
    if(osd)showOsd(`${preferredRate}× 倍速`);
  }
  syncRateControls();
  syncSidebarState();
  if(sidebarToggleBtn)sidebarToggleBtn.onclick=()=>toggleSidebar();
  if(shortcutsBtn)shortcutsBtn.onclick=()=>setShortcutsOpen(Boolean(shortcutsPop?.hidden));
  function showOsd(text){
    const osd=document.getElementById('player-osd');
    if(!osd)return;
    osd.textContent=text;
    osd.classList.add('show');
    clearTimeout(osdTimer);
    osdTimer=setTimeout(()=>osd.classList.remove('show'),900);
  }
  function renderModeButtons(){
    const autoBtn=document.getElementById('player-autoplay'),loopBtn=document.getElementById('player-loop');
    if(autoBtn)autoBtn.setAttribute('aria-pressed',String(autoNext));
    if(loopBtn)loopBtn.setAttribute('aria-pressed',String(loopMode));
    video.loop=loopMode;
  }
  function renderPlaylistButtons(){
    const prevBtn=document.getElementById('player-prev'),nextBtn=document.getElementById('player-next');
    const imPrevBtn=document.getElementById('player-immersive-prev'),imNextBtn=document.getElementById('player-immersive-next');
    const index=current?playlist.indexOf(current.id):-1;
    const prevDisabled=index<=0,nextDisabled=index<0||index>=playlist.length-1;
    if(prevBtn)prevBtn.disabled=prevDisabled;
    if(nextBtn)nextBtn.disabled=nextDisabled;
    if(imPrevBtn)imPrevBtn.disabled=prevDisabled;
    if(imNextBtn)imNextBtn.disabled=nextDisabled;
    const topContext=document.getElementById('player-top-context');
    if(topContext)topContext.textContent=playlist.length>1&&index>=0?`${currentGroupName} · ${index+1} / ${playlist.length}`:currentGroupName;
    const relatedCount=document.getElementById('related-count');
    if(relatedCount)relatedCount.textContent=playlist.length>0&&index>=0?`${index+1} / ${playlist.length}`:'';
    const relatedHeading=document.querySelector?.('.related-videos h3');
    if(relatedHeading)relatedHeading.textContent='同组影片列表';
  }
  function stepPlaylist(delta){
    if(!current)return Promise.resolve();
    const index=playlist.indexOf(current.id);
    const target=index>=0?playlist[index+delta]:null;
    if(!target)return Promise.resolve();
    return open(target,{immersive:immersiveMode,queue:immersiveQueue});
  }
  renderModeButtons();
  function save(){
    if(!current||loading||!Number.isFinite(video.currentTime))return Promise.resolve();
    const id=current.id,progress=video.ended?0:video.currentTime;
    saveChain=saveChain.catch(()=>{}).then(()=>api(`/api/videos/${id}`,'PATCH',{progress})).catch(e=>toast(e.message,true));
    return saveChain;
  }
  function favoriteButton(){
    const on=Boolean(current?.favorite);
    const b=document.getElementById('player-favorite');
    if(b){b.innerHTML=icon('heart')+(on?'已收藏':'收藏');b.classList?.toggle?.('is-favorite',on);}
    const imFav=document.getElementById('player-immersive-fav');
    if(imFav){
      imFav.innerHTML=icon('heart');
      imFav.classList?.toggle?.('is-favorite',on);
      imFav.setAttribute?.('aria-pressed',String(on));
      imFav.setAttribute?.('aria-label',on?'取消收藏':'收藏');
      imFav.title=on?'取消收藏（L）':'收藏（L）';
    }
  }
  async function toggleFavorite({osd=false}={}){
    if(!current)return;
    const id=current.id,ticket=revision,nextFav=!current.favorite;
    if(nextFav){
      for(const b of [document.getElementById('player-favorite'),document.getElementById('player-immersive-fav')]){
        if(!b)continue;
        b.classList?.remove?.('is-fav-pop');void b.offsetWidth;b.classList?.add?.('is-fav-pop');
        b.addEventListener?.('animationend',()=>b.classList?.remove?.('is-fav-pop'),{once:true});
      }
    }
    try{
      const result=await api(`/api/videos/${id}`,'PATCH',{favorite:nextFav});
      if(ticket!==revision||current?.id!==id)return;
      current.favorite=result.favorite;
      favoriteButton();
      if(osd)showOsd(result.favorite?'已收藏':'已取消收藏');
      await refresh();
    }catch(e){if(ticket===revision)toast(e.message,true);}
  }
  async function open(id,options={}){
    const ticket=++revision;
    immersiveMode=Boolean(options?.immersive);
    immersiveQueue=Array.isArray(options?.queue)&&options.queue.length?[...options.queue]:null;
    dialog.classList?.toggle?.('is-immersive',immersiveMode);
    dialog.classList?.remove?.('is-immersive-idle');
    const imBar=document.getElementById('player-immersive-bar'),imTitle=document.getElementById('player-immersive-title');
    if(imBar)imBar.hidden=!immersiveMode;
    video.pause();const pendingSave=save();current=null;loading=true;await pendingSave;
    if(ticket!==revision)return;
    stopPreview();
    onOpen?.();
    try{
      const v=await api(`/api/videos/${id}`);
      if(ticket!==revision)return;
      if(v.state&&v.state!=='ready')throw new Error('视频的删除尚未完成，请从更多操作中重试删除');
      current=v;loading=true;lastSaved=0;
      currentGroupName=v.groupId?document.querySelector(`[data-group="${v.groupId}"] .group-label`)?.textContent||'分组':'未分组';
      playlist=immersiveQueue?[...immersiveQueue]:[id];
      if(!playlist.includes(id))playlist.unshift(id);
      renderPlaylistButtons();
      const titleEl=document.getElementById('player-title');
      if(titleEl){titleEl.textContent=v.title;titleEl.title=v.title;}
      if(imTitle)imTitle.textContent=v.title;
      document.getElementById('player-meta').textContent=`${currentGroupName} · ${duration(v.duration)} · ${bytes(v.size)}`;
      document.getElementById('player-tags').innerHTML=(v.tags||[]).map(t=>`<button type="button" class="tag tag-button" data-player-tag="${escapeHtml(t)}" title="按标签筛选：${escapeHtml(t)}">#${escapeHtml(t)}</button>`).join('');
      document.getElementById('resume-notice').classList.add('hidden');error.classList.add('hidden');favoriteButton();renderModeButtons();
      if(rateSelect)rateSelect.value=String(preferredRate);
      syncRateControls();
      video.playbackRate=preferredRate;video.src=`/media/${id}`;video.poster=v.coverType?`/covers/${id}?v=${v.coverVersion}`:'';
      if(!dialog.open)dialog.showModal();
      wakeImmersiveControls();
      if(immersiveQueue)return;
      const related=await api(`/api/videos?group=${v.groupId||'ungrouped'}&limit=24`);
      if(ticket!==revision||current?.id!==id)return;
      const items=Array.isArray(related?.items)?related.items:[];
      playlist=items.map(x=>x.id);
      if(!playlist.includes(id))playlist.unshift(id);
      renderPlaylistButtons();
      const relatedList=document.getElementById('related-list');
      if(relatedList){
        const queueHtml=items.map(x=>{
          const isCurrent=x.id===id;
          return `<button class="related-item${isCurrent?' is-current':''}" data-play="${x.id}"${isCurrent?' aria-current="true"':''}><span class="related-thumb">${x.coverType?`<img src="/covers/${x.id}?v=${x.coverVersion}" alt="" loading="lazy">`:icon('film')}<span class="related-duration">${duration(x.duration)}</span>${isCurrent?'<span class="related-playing-badge">播放中</span>':''}</span><span class="related-info"><span class="related-title">${escapeHtml(x.title)}</span>${isCurrent?'<small class="related-now">正在播放</small>':''}</span></button>`;
        }).join('');
        relatedList.innerHTML=queueHtml+(items.length<=1?'<p class="muted related-empty">这个分组暂时没有其他视频。</p>':'');
        relatedList.querySelector?.('.related-item.is-current')?.scrollIntoView?.({block:'nearest'});
      }
    }catch(e){if(ticket===revision){loading=false;toast(e.message,true);}}
  }
  video.onloadedmetadata=()=>{
    if(!current)return;
    const length=Number.isFinite(video.duration)?video.duration:0;
    if(length&&Math.abs((current.duration||0)-length)>.5)api(`/api/videos/${current.id}`,'PATCH',{duration:length}).catch(()=>{});
    if(current.progress>1&&length&&current.progress<length-2){
      video.currentTime=current.progress;
      const notice=document.getElementById('resume-notice');
      notice.querySelector('span').textContent=`已继续至 ${duration(current.progress)}`;
      notice.classList.remove('hidden');
      if(immersiveMode)showOsd(`已继续至 ${duration(current.progress)}`);
    }
    loading=false;video.play().catch(()=>{});
  };
  video.onerror=()=>{
    loading=false;error.classList.remove('hidden');error.innerHTML=`<div>${current?.missing?'本地文件缺失，请恢复完整备份。':'当前浏览器无法播放这个文件。文件已经保存在影片库中，可转换格式后重新上传。'}<br><a href="/media/${current?.id}" download>下载原文件</a></div>`;
  };
  video.ontimeupdate=()=>{if(video.currentTime-lastSaved>=4||video.currentTime<lastSaved){lastSaved=video.currentTime;void save();}};
  video.onplay=()=>wakeImmersiveControls();
  video.onpause=()=>{void save();wakeImmersiveControls();};
  video.onended=()=>{
    void save();
    if(autoNext&&!video.loop&&current){
      const idx=playlist.indexOf(current.id);
      if(idx>=0&&idx<playlist.length-1){showOsd('正在播放下一条');void stepPlaylist(1);}
    }
  };
  document.getElementById('restart-video').onclick=()=>{video.currentTime=0;document.getElementById('resume-notice').classList.add('hidden');video.play().catch(()=>{});};
  if(rateSelect){
    rateSelect.onchange=e=>{applyPreferredRate(Number(e.target.value)||1);};
    rateSelect.addEventListener?.('wheel',e=>{
      e.preventDefault();
      const idx=Math.max(0,RATES.indexOf(preferredRate));
      const dir=e.deltaY<0?1:-1;
      const next=RATES[Math.max(0,Math.min(RATES.length-1,idx+dir))];
      if(next!==preferredRate)applyPreferredRate(next);
    },{passive:false});
  }
  const favBtn=document.getElementById('player-favorite');
  if(favBtn)favBtn.onclick=()=>toggleFavorite();
  document.getElementById('player-edit').onclick=async()=>{
    if(!current)return;
    const id=current.id,ticket=revision;
    video.pause();
    try{
      // 编辑使用独立弹窗，先退出播放器的全屏，避免手机视频层遮挡表单。
      if(video.webkitDisplayingFullscreen)video.webkitExitFullscreen?.();
      const full=document.fullscreenElement||document.webkitFullscreenElement;
      if(full&&(full===dialog||dialog.contains(full))){
        if(document.exitFullscreen)await document.exitFullscreen();
        else if(document.webkitExitFullscreen)await document.webkitExitFullscreen();
      }
      if(ticket!==revision||current?.id!==id)return;
      playerDialog.classList.remove('is-pseudo-fullscreen');
      const closed=new Promise(resolve=>dialog.addEventListener('close',resolve,{once:true}));
      dialog.close(); // close处理保存进度、移除src与释放解码器。
      await closed; // close事件排队执行，已有清理监听先执行后才打开编辑。
      if(revision!==ticket+1||current)return;
      await edit(id);
    }catch(error){toast(error.message,true);}
  };
  document.getElementById('related-list').onclick=e=>{const button=e.target.closest('[data-play]');if(button&&button.dataset.play!==current?.id)void open(button.dataset.play);};
  const prevButton=document.getElementById('player-prev'),nextButton=document.getElementById('player-next');
  const autoplayButton=document.getElementById('player-autoplay'),loopButton=document.getElementById('player-loop');
  const tagsBox=document.getElementById('player-tags');
  if(prevButton)prevButton.onclick=()=>void stepPlaylist(-1);
  if(nextButton)nextButton.onclick=()=>void stepPlaylist(1);
  if(autoplayButton)autoplayButton.onclick=()=>{
    autoNext=!autoNext;if(autoNext)loopMode=false;
    writePref(AUTO_KEY,autoNext?'1':'0');writePref(LOOP_KEY,loopMode?'1':'0');
    renderModeButtons();showOsd(autoNext?'已开启自动连播':'已关闭自动连播');
  };
  if(loopButton)loopButton.onclick=()=>{
    loopMode=!loopMode;if(loopMode)autoNext=false;
    writePref(LOOP_KEY,loopMode?'1':'0');writePref(AUTO_KEY,autoNext?'1':'0');
    renderModeButtons();showOsd(loopMode?'已开启单曲循环':'已关闭单曲循环');
  };
  if(tagsBox)tagsBox.onclick=e=>{
    const btn=e.target?.closest?.('[data-player-tag]');if(!btn)return;
    const tag=btn.dataset.playerTag;if(!tag)return;
    dialog.close?.();
    onTagClick?.(tag);
  };
  // 手机全屏：优先用标准 API；iPhone Safari 没有标准 API，退回「伪全屏」CSS 铺满
  const fullscreenButton=document.getElementById('player-fullscreen');
  const imPrevButton=document.getElementById('player-immersive-prev'),imNextButton=document.getElementById('player-immersive-next');
  const imFavButton=document.getElementById('player-immersive-fav'),imRateButton=document.getElementById('player-immersive-rate');
  const imFullscreenButton=document.getElementById('player-immersive-fullscreen');
  const imCloseButton=document.getElementById('player-immersive-close');
  if(imPrevButton)imPrevButton.onclick=()=>{wakeImmersiveControls();void stepPlaylist(-1);};
  if(imNextButton)imNextButton.onclick=()=>{wakeImmersiveControls();void stepPlaylist(1);};
  if(imFavButton)imFavButton.onclick=()=>{wakeImmersiveControls();void toggleFavorite({osd:true});};
  if(imRateButton)imRateButton.onclick=()=>{
    const idx=RATES.indexOf(preferredRate);
    applyPreferredRate(RATES[(idx+1)%RATES.length]);
    wakeImmersiveControls();
  };
  const isPseudoFullscreen=()=>Boolean(playerDialog?.classList?.contains?.('is-pseudo-fullscreen'));
  const isFullscreen=()=>Boolean(document.fullscreenElement||document.webkitFullscreenElement||isPseudoFullscreen());
  function updateFullscreenButton(){
    const on=isFullscreen();
    for(const btn of [fullscreenButton,imFullscreenButton]){
      if(!btn)continue;
      btn.innerHTML=icon(on?'compress':'expand');
      btn.setAttribute('aria-label',on?'退出全屏':'全屏播放');
      btn.title=on?'退出全屏':'全屏播放';
    }
  }
  async function toggleFullscreen(){
    try{
      if(isFullscreen()){
        // 先看是不是「伪全屏」，是就直接收掉，不必去动别人的全屏状态
        if(isPseudoFullscreen()){playerDialog.classList.remove('is-pseudo-fullscreen');return;}
        if(document.exitFullscreen)await document.exitFullscreen();
        else if(document.webkitExitFullscreen)document.webkitExitFullscreen();
        return;
      }
      const request=playerDialog?.requestFullscreen?.bind(playerDialog)||playerDialog?.webkitRequestFullscreen?.bind(playerDialog);
      if(request){
        try{await request();return;}
        catch{/* 没有用户手势或被拒绝时退回伪全屏 */}
      }
      playerDialog?.classList?.add('is-pseudo-fullscreen');
    }finally{
      updateFullscreenButton();
    }
  }
  fullscreenButton?.addEventListener('click',()=>void toggleFullscreen());
  if(imFullscreenButton)imFullscreenButton.onclick=()=>void toggleFullscreen();
  if(imCloseButton)imCloseButton.onclick=()=>{
    if(isPseudoFullscreen())playerDialog.classList.remove('is-pseudo-fullscreen');
    if(document.fullscreenElement===dialog&&document.exitFullscreen)void document.exitFullscreen().catch(()=>{});
    dialog.close();
  };
  dialog.addEventListener('pointermove',()=>{if(immersiveMode)wakeImmersiveControls();},{passive:true});
  dialog.addEventListener('pointerdown',()=>{if(immersiveMode)wakeImmersiveControls();},{passive:true});
  for(const name of ['fullscreenchange','webkitfullscreenchange']){
    document.addEventListener(name,()=>{
      if(!document.fullscreenElement&&!document.webkitFullscreenElement)playerDialog?.classList?.remove('is-pseudo-fullscreen');
      updateFullscreenButton();
    });
  }
  updateFullscreenButton();

  // 双击画面切换全屏，避开底部 56px 原生控制条与浮层按钮，防止双击快进或点按钮误触全屏
  const screen=document.querySelector?.('.player-screen');
  (screen||video)?.addEventListener?.('dblclick',e=>{
    if(e?.target?.closest?.('button,a,.player-immersive-bar,.player-error,.player-osd'))return;
    const box=video?.getBoundingClientRect?.()||screen?.getBoundingClientRect?.();
    if(box&&box.height>0&&Number.isFinite(e?.clientY)&&e.clientY>=box.bottom-56)return;
    void toggleFullscreen();
  });
  dialog.addEventListener('click',e=>{
    if(shortcutsPop&&!shortcutsPop.hidden&&!e.target?.closest?.('#player-shortcuts-pop')&&!e.target?.closest?.('#player-shortcuts-btn'))setShortcutsOpen(false);
  });
  if(typeof HTMLDialogElement==='undefined'||!('closedBy' in HTMLDialogElement.prototype)){
    let outsideDown=false;
    const isOutside=e=>{
      if(e.target!==dialog)return false;
      const r=dialog.getBoundingClientRect?.();
      if(!r||(r.width===0&&r.height===0))return true;
      return e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom;
    };
    dialog.addEventListener('pointerdown',e=>{outsideDown=!immersiveMode&&!isFullscreen()&&isOutside(e);});
    dialog.addEventListener('pointerup',e=>{if(outsideDown&&!immersiveMode&&!isFullscreen()&&isOutside(e))dialog.close();outsideDown=false;});
  }
  dialog.addEventListener('keydown',e=>{
    if(!current||e.ctrlKey||e.metaKey||e.altKey||e.target?.closest?.('input,textarea,select,[contenteditable="true"]'))return;
    const k=e.key.toLowerCase();
    if(k==='k'||(e.key===' '&&!e.target?.closest?.('button,a'))){
      e.preventDefault();
      if(video.paused){video.play().catch(()=>{});showOsd('继续播放');}
      else{video.pause();showOsd('已暂停');}
      return;
    }
    if(e.key==='ArrowLeft'||e.key==='ArrowRight'){
      e.preventDefault();
      const delta=(e.shiftKey?15:5)*(e.key==='ArrowRight'?1:-1);
      const max=Number.isFinite(video.duration)&&video.duration>0?video.duration:Infinity;
      video.currentTime=Math.max(0,Math.min(max,(Number(video.currentTime)||0)+delta));
      showOsd(delta>0?`快进 ${delta} 秒`:`快退 ${-delta} 秒`);
      return;
    }
    if(e.key==='ArrowUp'||e.key==='ArrowDown'){
      e.preventDefault();
      const curVol=Number.isFinite(Number(video.volume))?Number(video.volume):1;
      const next=Math.max(0,Math.min(1,Math.round((curVol+(e.key==='ArrowUp'?0.1:-0.1))*10)/10));
      video.volume=next;
      if(next>0&&video.muted)video.muted=false;
      showOsd(`音量 ${Math.round(next*100)}%`);
      return;
    }
    if(k==='m'){e.preventDefault();video.muted=!video.muted;showOsd(video.muted?'已静音':'恢复声音');return;}
    if(k==='f'){e.preventDefault();void toggleFullscreen();return;}
    if(k==='l'){e.preventDefault();void toggleFavorite({osd:true});return;}
    if(k==='t'&&!immersiveMode){e.preventDefault();toggleSidebar();return;}
    if(e.key==='?'&&!immersiveMode){e.preventDefault();if(shortcutsPop)setShortcutsOpen(shortcutsPop.hidden);return;}
    if(e.key==='1'){e.preventDefault();applyPreferredRate(1);return;}
    if(e.key==='['||e.key===']'){
      e.preventDefault();
      const idx=Math.max(0,RATES.indexOf(preferredRate));
      const nextIdx=Math.max(0,Math.min(RATES.length-1,idx+(e.key===']'?1:-1)));
      applyPreferredRate(RATES[nextIdx]);
      return;
    }
    if(k==='p'){e.preventDefault();void stepPlaylist(-1);return;}
    if(k==='n'){e.preventDefault();void stepPlaylist(1);}
  });

  dialog.addEventListener('close',()=>{
    clearTimeout(osdTimer);clearTimeout(immersiveIdleTimer);immersiveIdleTimer=null;
    setShortcutsOpen(false);
    document.getElementById('player-osd')?.classList?.remove('show');
    dialog.classList?.remove?.('is-immersive');
    dialog.classList?.remove?.('is-immersive-idle');
    dialog.classList?.remove?.('is-pseudo-fullscreen');
    const imBar=document.getElementById('player-immersive-bar');
    if(imBar)imBar.hidden=true;
    if(document.fullscreenElement===dialog&&document.exitFullscreen)void document.exitFullscreen().catch(()=>{});
    immersiveMode=false;immersiveQueue=null;currentGroupName='正在观看';
    video.pause();void save();revision++;current=null;loading=false;playlist=[];renderPlaylistButtons();video.removeAttribute('src');video.load();refresh().catch(e=>toast(e.message,true));
  });
  return {open,get current(){return current;}};
}

let preview=null,previewTimer,pendingThumb=null;
export function stopPreview(){
  clearTimeout(previewTimer);previewTimer=null;pendingThumb=null;
  if(preview){const {videos,thumb,grid,observer,nudge}=preview;preview=null;clearTimeout(nudge);observer?.disconnect();
    for(const video of videos){video.onloadedmetadata=video.onseeked=video.ontimeupdate=video.onended=video.onerror=null;video.pause();video.removeAttribute('src');video.load();}
    grid.remove();thumb.classList.remove('is-previewing');thumb.style.transformOrigin='';
    // 按钮版的选中态跟着预览一起复位
    const button=thumb.querySelector?.('.card-preview');button?.setAttribute('aria-pressed','false');}
}
const PREVIEW_SECONDS=15,PREVIEW_SCALE=1.8;
const DEFAULT_PREVIEW_RATIO=16/9;
// 解码前用已保存比例兜底；旧资料缺少尺寸时暂用16:9。
function cardRatio(grid){
  const card=grid?.closest?.('.video-card');
  const ratio=Number(card?.dataset?.ratio);
  return Number.isFinite(ratio)&&ratio>0?ratio:DEFAULT_PREVIEW_RATIO;
}
// 四格预览独立于卡片尺寸：统一长边，按真实比例求短边，避免竖卡等宽放大后过高。
// touch=true 表示由手机长按触发，尺寸按手机屏幕算（见函数内的说明）。
function applyPreviewRatio(grid,container,touch=false){
  const style=grid?.style;if(!style||typeof style.setProperty!=='function')return;
  const video=grid.children?.[0];
  const width=Number(video?.videoWidth)||0,height=Number(video?.videoHeight)||0;
  const ratio=width>0&&height>0?width/height:cardRatio(grid);
  style.setProperty('--preview-ratio',String(ratio));
  const thumb=grid.closest?.('.thumbnail'),boxWidth=thumb?.clientWidth,boxHeight=thumb?.clientHeight;
  if(!(boxWidth>0&&boxHeight>0))return;
  const bounds=container.getBoundingClientRect(),rect=thumb.getBoundingClientRect();
  const viewportHeight=Number(window.innerHeight)||Infinity;

  if(touch){
    /**
     * 手机上的尺寸规则（和桌面完全不同）：
     * 桌面的逻辑是「卡片放大 1.8 倍，再夹进列表容器」，因为桌面卡片只有 ~320px 宽。
     * 但在手机上卡片本来就占满屏宽（约 90%），照搬会得到两个坏结果：
     *   - 竖屏：无处放大，预览和卡片一样大（实测 1.01 倍）；
     *   - 横屏：被视口高度一夹，预览反而比卡片还小（实测 0.63 倍）。
     * 所以手机上改成「按视频自身比例，尽量放大到屏幕允许的极限」：
     * 竖屏视频的卡片是横的，这里可以变成很高的一格，收益最大。
     * 四周留 12px 边距，保证任何情况下都不超出屏幕。
     */
    const viewportWidth=Number(window.innerWidth)||boxWidth;
    const safeHeight=Number.isFinite(viewportHeight)?viewportHeight:900;
    const margin=12;
    const availW=Math.max(120,viewportWidth-margin*2);
    const availH=Math.max(120,safeHeight-margin*2);
    let w=Math.min(boxWidth*PREVIEW_SCALE,availW);
    let h=w/ratio;
    if(h>availH){h=availH;w=h*ratio;}
    const screenLeft=Math.max(margin,Math.min((viewportWidth-w)/2,viewportWidth-margin-w));
    const centredTop=rect.top+(boxHeight-h)/2;
    const top=Math.max(margin,Math.min(centredTop,safeHeight-margin-h));
    style.setProperty('--preview-width',`${w}px`);
    style.setProperty('--preview-height',`${h}px`);
    style.setProperty('--preview-left',`${screenLeft-rect.left}px`);
    style.setProperty('--preview-top',`${top-rect.top}px`);
    return;
  }

  // 预览就是「卡片放大 PREVIEW_SCALE 倍」，再夹进可视区域与视口高度。
  const available=Math.max(1,Math.min(bounds.right-bounds.left,viewportHeight-24));
  const grow=Math.min(PREVIEW_SCALE,available/Math.max(boxWidth,boxHeight));
  const previewWidth=boxWidth*grow,previewHeight=boxHeight*grow;
  const left=Math.max(bounds.left,Math.min(rect.left+(boxWidth-previewWidth)/2,bounds.right-previewWidth));
  const top=Math.max(12,Math.min(rect.top+(boxHeight-previewHeight)/2,viewportHeight-12-previewHeight));
  style.setProperty('--preview-width',`${previewWidth}px`);
  style.setProperty('--preview-height',`${previewHeight}px`);
  style.setProperty('--preview-left',`${left-rect.left}px`);
  style.setProperty('--preview-top',`${top-rect.top}px`);
}
export function attachPreviews(container,isSelecting,{onOpen=null}={}){
  const canPreview=thumb=>Boolean(thumb)&&thumb.dataset?.previewable!=='false';
  const blocked=()=>isSelecting()||Boolean(document.querySelector('dialog[open]'));

  // 生成 2×2 静音预览。鼠标悬停与手机长按共用这一份逻辑，
  // 保证两边的行为（格子比例、15 秒分段、失败回退）完全一致；
  // 只有尺寸规则不同（touch=true 时按手机屏幕算）。
  function openPreview(thumb,touch=false){
    if(!thumb||!thumb.isConnected||blocked())return;
    stopPreview();
    onOpen?.();
    const grid=document.createElement('div');grid.className='preview-grid';grid.setAttribute('aria-hidden','true');
    const videos=[];preview={videos,thumb,grid,container,touch,openedAt:Date.now(),scrollY:Number(window.scrollY)||0};
    let failures=0;
    const active=()=>preview?.grid===grid;
    // 单个格子失败不整体关闭（否则稍有解码/网络波动整个预览就闪一下没了）；
    // 四格全部失败才收起——那是这段视频确实放不了。
    const fail=()=>{if(!active())return;failures++;if(failures>=4)stopPreview();};
    for(let i=0;i<4;i++){
      const video=document.createElement('video');videos.push(video);
      video.muted=true;video.defaultMuted=true;video.playsInline=true;video.setAttribute('aria-hidden','true');
      if(touch){
        // 手机上必须尽早开始播放：
        // 有些手机浏览器（省流量模式、低电量模式）会把 preload 强制降级成 none，
        // metadata 迟迟不来。若一直等 loadedmetadata 才 play()，预览就会停在第一帧不动。
        // 这里改成 preload=auto + autoplay/muted 属性（iOS 只认属性，不只看 property），
        // 并在拿到 src 后立刻 play()，让浏览器自己去拉数据。
        video.preload='auto';
        video.setAttribute('muted','');
        video.setAttribute('playsinline','');
        video.setAttribute('webkit-playsinline','');
        video.autoplay=true;
      }else{
        video.preload='metadata';
      }
      let start=0,end=PREVIEW_SECONDS;
      const play=()=>{if(!active())return;video.play().then(()=>{if(!active())video.pause();}).catch(fail);};
      video.onloadedmetadata=()=>{if(!active())return;if(!Number.isFinite(video.duration)||video.duration<=0){fail();return;}
        video._metaReady=true;
        if(!touch)video.preload='auto';
        applyPreviewRatio(grid,container,touch);
        const length=Math.min(PREVIEW_SECONDS,video.duration);
        start=video.duration>PREVIEW_SECONDS?(video.duration-PREVIEW_SECONDS)*i/3:0;end=start+length;
        if(start>0)video.currentTime=start;else play();};
      video.onseeked=play;
      video.ontimeupdate=()=>{if(active()&&video.currentTime>=end)video.currentTime=start;};
      video.onended=()=>{if(active()){video.currentTime=start;if(start===0)play();}};
      video.onerror=fail;grid.append(video);
    }
    thumb.classList.add('is-previewing');thumb.prepend(grid);
    const baseSrc=`/media/${thumb.dataset.play}`;
    for(let i=0;i<videos.length;i++)videos[i].src=`${baseSrc}?preview=${i}`;
    if(touch){
      for(const video of videos)video.play().catch(fail);
      // 有的浏览器在数据到达前会静默忽略 play()，900ms 后再补一次
      preview.nudge=setTimeout(()=>{
        if(!active())return;
        for(const video of videos)if(video.paused)video.play().catch(()=>{});
      },900);
    }else{
      preview.nudge=setTimeout(()=>{
        if(!active())return;
        for(const video of videos)if(video._metaReady&&video.paused)video.play().catch(()=>{});
      },1200);
    }
    applyPreviewRatio(grid,container,touch);
    if(typeof ResizeObserver==='function'){const observer=new ResizeObserver(()=>{if(active())applyPreviewRatio(grid,container,touch);});preview.observer=observer;observer.observe(thumb);}
  }

  container.addEventListener('pointerover',e=>{
    const thumb=e.target.closest('.thumbnail');if(!thumb||thumb.contains(e.relatedTarget)||e.pointerType!=='mouse'||!canPreview(thumb))return;
    if(preview&&!preview.touch&&preview.thumb===thumb)return;
    if(previewTimer&&pendingThumb===thumb)return;
    stopPreview();
    pendingThumb=thumb;
    previewTimer=setTimeout(()=>{pendingThumb=null;if(blocked())return;openPreview(thumb);},300);
  });
  // 只在鼠标离开时停止：触摸抬起时浏览器也会派发 pointerout（relatedTarget 为 null），
  // 不区分的话会在每次点击后立刻把刚打开的按钮预览关掉，导致「再点一次收不起来」。
  container.addEventListener('pointerout',e=>{
    if(e.pointerType!=='mouse')return;
    const thumb=e.target.closest('.thumbnail');if(thumb&&!thumb.contains(e.relatedTarget))stopPreview();
  });

  // ---- 手机端：封面上的「预览」按钮 ----
  // 之前试过长按，但在手机上长按会和系统手势抢：浏览器/系统会先弹出自己的菜单
  // （保存图片、在新标签页打开、甚至跳到系统设置），预览根本起不来。
  // 改成一个明确的按钮：点一下出四格预览，再点一下（或点别处 / 滚动）收起。
  // 桌面端用悬停，不需要这个按钮（CSS 在触屏媒体查询里才显示）。
  function previewButtonOf(node){return node?.closest?.('.card-preview')??null;}

  // 有的手机浏览器一次点击会派发两次 click，第二次会把刚打开的预览又关掉（表现就是「闪一下」）。
  // 用一个短时间去抖：同一按钮 400ms 内的后续 click 直接忽略。
  let lastButtonClickAt=0;
  container.addEventListener('click',e=>{
    const button=previewButtonOf(e.target);
    if(!button)return;
    // 这次点击不能继续冒泡到卡片上，否则会顺手打开播放器
    e.stopImmediatePropagation?.();
    e.preventDefault?.();
    const now=Date.now();
    if(now-lastButtonClickAt<400)return;
    lastButtonClickAt=now;
    const thumb=button.closest('.thumbnail');
    if(!thumb)return;
    if(preview&&preview.thumb===thumb){stopPreview();return;}
    if(!canPreview(thumb)||blocked())return;
    stopPreview();
    openPreview(thumb,true);
    button.setAttribute('aria-pressed','true');
  });

  // 点按钮以外的地方收起（预览是浮在卡片上的，点空白处应该收起来）
  document.addEventListener('click',e=>{
    if(!preview||!preview.touch)return;
    // 打开预览的那一次点击本身也会冒泡到这里，不能把它当成「点外面」
    if(Date.now()-(preview.openedAt||0)<400)return;
    // 用 contains 而不是 closest：点在按钮里的 <svg> 上时，某些内核没有 svg.closest，
    // 会误判成「点外面」而把预览立刻关掉。
    if(preview.thumb.contains?.(e.target))return;
    if(previewButtonOf(e.target)||e.target?.closest?.('.preview-grid'))return;
    stopPreview();
  });
  // 滚动时收起：按钮版的预览是浮层，跟着滚会显得漂浮。
  // 但不能一有 scroll 就收：手机上地址栏收起/展开、以及打开浮层引起的布局微调都会派发 scroll，
  // 那样预览会「闪一下」就没了。所以要求「确实滚动了 8px 以上」才收起。
  window.addEventListener('scroll',()=>{
    if(!preview||!preview.touch)return;
    if(Date.now()-(preview.openedAt||0)<300)return;
    const delta=Math.abs((Number(window.scrollY)||0)-(preview.scrollY||0));
    if(delta<8)return;
    stopPreview();
  },{passive:true});

  window.addEventListener('resize',()=>{if(preview)applyPreviewRatio(preview.grid,preview.container,preview.touch);});
  window.addEventListener('scroll',()=>{if(preview)applyPreviewRatio(preview.grid,preview.container,preview.touch);},{passive:true,capture:true});
  window.addEventListener('blur',stopPreview);window.addEventListener('pagehide',stopPreview);
  document.addEventListener('visibilitychange',()=>{if(document.hidden)stopPreview();});
}

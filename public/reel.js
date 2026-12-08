// 刷视频（类似抖音）：全屏上下滑动，一次一个视频，自动播放/暂停。
// 支持两种方向：竖屏（默认）与横屏。方向判定优先用已保存的画面宽高，缺失时退回封面的真实比例。
import {api} from './api.js';
import {escapeHtml,icon} from './ui.js';

const PAGE_SIZE=48;        // 每页向服务端要多少条候选
const REEL_LIMIT=60;       // 一次最多刷多少条（懒加载到接近底部再继续取页）
const PRELOAD_AHEAD=2;     // 提前几屏创建 video 元素
const KEEP_RANGE=1;        // 当前屏前后各保留几屏的媒体；更远的释放，省手机解码器
const SAVE_INTERVAL=5;     // 播放中每隔几秒回写一次进度

// 是否匹配目标方向：优先用已保存的画面宽高；缺失时返回 null，交由封面比例补判
function matchesOrientation(v,orientation){
  const w=Number(v?.width),h=Number(v?.height);
  if(Number.isFinite(w)&&Number.isFinite(h)&&w>0&&h>0)return orientation==='portrait'?h>w:w>h;
  return null;
}

// 封面比例要等图片加载才知道，这里做一次异步补判（用 setupReel 传入的 coverSrc）
function coverMatches(v,orientation,coverSrc){
  return new Promise(resolve=>{
    if(!v?.coverType){resolve(false);return;}
    const img=new Image();
    img.onload=()=>resolve(orientation==='portrait'?img.naturalHeight>img.naturalWidth:img.naturalWidth>=img.naturalHeight);
    img.onerror=()=>resolve(false);
    img.src=coverSrc(v);
  });
}

const coverSrcOf=v=>`/covers/${encodeURIComponent(v.id)}?v=${v.coverVersion??0}`;
const mediaSrcOf=v=>`/media/${encodeURIComponent(v.id)}`;

export function setupReel({refresh=()=>{},coverSrc=coverSrcOf,mediaSrc=mediaSrcOf,orientation='portrait',getScope=()=>({name:'全库',label:'全库',query:{}})}={}){
  const landscape=orientation==='landscape';
  const dialog=document.createElement('dialog');
  dialog.className='reel-dialog'+(landscape?' reel-landscape':'');
  dialog.setAttribute('aria-label',landscape?'刷横屏视频':'刷竖屏视频');
  dialog.innerHTML='<div class="reel-stage"><div id="reel-track" class="reel-track" tabindex="0" aria-label="视频列表"></div>'
    +'<div class="reel-heading"><span class="reel-mode"></span><span class="reel-count"></span></div>'
    +'<button class="reel-close" type="button" aria-label="关闭">'+icon('close')+'</button>'
    +'<button class="reel-sound" type="button"></button>'
    +'<button class="reel-fullscreen" type="button" aria-label="全屏观看" aria-pressed="false"></button>'
    +'<div class="reel-status" role="status" aria-live="polite"></div>'
    +'<div id="reel-speed" class="reel-speed" aria-hidden="true">2.0× 快进中</div>'
    +'<div class="reel-heart" aria-hidden="true">'+icon('heart')+'</div>'
    +'<div class="reel-feedback" aria-live="polite"></div>'
    +'<div class="reel-toolbar"><button class="reel-play" type="button" aria-label="播放" disabled>'+icon('play')+'</button><span class="reel-time">0:00 / --:--</span><button class="reel-rate" type="button" aria-label="播放倍速 1×" title="切换播放倍速（[ / ]）">1×</button><button class="reel-shuffle" type="button" aria-label="重新洗牌" title="重新洗牌换一批（R）">'+icon('refresh')+'</button></div>'
    +'<div class="reel-navigation" aria-label="视频切换"><button class="reel-prev" type="button" aria-label="上一条" disabled>'+icon('back')+'<span>上一条</span></button><button class="reel-next" type="button" aria-label="下一条" disabled>'+icon('next')+'<span>下一条</span></button></div>'
    +'<div class="reel-progress" role="slider" tabindex="0" aria-label="播放进度" aria-valuemin="0" aria-valuemax="0" aria-valuenow="0" aria-disabled="true"><span class="reel-progress-fill"></span></div>'
    +'<div class="reel-hint muted">上下滑动 / ↑↓ 切换 · ←→ 快退/快进 · 空格暂停 · [ ] 倍速 · 长按 2× · M 静音 · F 全屏 · L 收藏 · R 洗牌</div></div>';
  document.body.append(dialog);

  const track=dialog.querySelector('#reel-track');
  const stage=dialog.querySelector('.reel-stage');
  const fullscreenButton=dialog.querySelector('.reel-fullscreen');
  const status=dialog.querySelector('.reel-status');
  const progressBar=dialog.querySelector('.reel-progress');
  const progress=dialog.querySelector('.reel-progress-fill');
  const speedBadge=dialog.querySelector('#reel-speed')||dialog.querySelector('.reel-speed');
  const heartFx=dialog.querySelector('.reel-heart');
  const soundButton=dialog.querySelector('.reel-sound');
  const playButton=dialog.querySelector('.reel-play'),timeLabel=dialog.querySelector('.reel-time'),feedback=dialog.querySelector('.reel-feedback');
  const rateButton=dialog.querySelector('.reel-rate'),shuffleButton=dialog.querySelector('.reel-shuffle');
  const prevButton=dialog.querySelector('.reel-prev'),nextButton=dialog.querySelector('.reel-next'),countLabel=dialog.querySelector('.reel-count');
  dialog.querySelector('.reel-mode').textContent=landscape?'刷横屏':'刷视频 · 竖屏';
  let items=[],page=1,pages=1,loading=false,active=null,saveTimer=null,exhausted=false;
  let sessionId=0;         // 关闭/重开后，旧请求不得修改新会话
  let previousBodyOverflow='',previousRootOverflow='';
  let lastSaved=0,closed=true;
  let scope={name:'全库',label:'全库',query:{}};
  let controlsTimer=null,pointerOverControls=false,pointerDown=false,wakeTouch=null,wakeClickTimer=null,consumeWakeClick=false;
  let fullscreenBusy=false,fullscreenNotice='';
  const CONTROLS_IDLE_MS=2500;
  const HOLD_MS=360;            // 按住多久算长按（360ms）
  const HOLD_PRE_MOVE_PX=12;    // 长按触发前的滑动取消阈值
  const HOLD_ACTIVE_MOVE_PX=14; // 倍速触发后的轻微抖动容差
  const HOLD_RIGHT_RATIO=0.62;  // 屏幕右侧 2× 快进热区起点
  const DOUBLE_TAP_MS=280; // 两次点击间隔小于这个值算双击
  const HEART_MS=900;      // 爱心特效持续时间
  const FAST_RATE=2;       // 长按时的倍速
  const REEL_RATES=[1,1.25,1.5,2];
  const RATE_KEY='yingku.reel.rate';
  const SOUND_KEY='yingku.reel.muted';   // 记住「刷视频要不要声音」，和列表页悬停预览的静音互不影响
  let baseRate=1,speedTimer=null;
  try{const savedRate=Number(globalThis.localStorage?.getItem(RATE_KEY));if(REEL_RATES.includes(savedRate))baseRate=savedRate;}catch{}
  function showSpeedBadge(text){
    if(!speedBadge)return;
    clearTimeout(speedTimer);
    speedBadge.textContent=text;
    speedBadge.classList.add('show');
    speedTimer=setTimeout(()=>{
      speedTimer=null;
      if(!holding)speedBadge.classList.remove('show');
    },900);
  }
  function renderRateButton(){
    if(!rateButton)return;
    rateButton.textContent=`${baseRate}×`;
    rateButton.setAttribute('aria-label',`播放倍速 ${baseRate}×`);
    rateButton.classList.toggle('is-fast',baseRate!==1);
  }
  function setBaseRate(nextRate,{announce=false}={}){
    baseRate=REEL_RATES.includes(nextRate)?nextRate:1;
    try{globalThis.localStorage?.setItem(RATE_KEY,String(baseRate));}catch{}
    if(!holding)applyRate(baseRate);
    renderRateButton();
    if(announce)showSpeedBadge(`${baseRate}× 倍速`);
    wakeControls();
  }
  function cycleRate(){
    const idx=REEL_RATES.indexOf(baseRate);
    setBaseRate(REEL_RATES[(idx+1)%REEL_RATES.length],{announce:true});
  }
  function stepRate(delta){
    const idx=Math.max(0,REEL_RATES.indexOf(baseRate));
    const nextIdx=Math.max(0,Math.min(REEL_RATES.length-1,idx+delta));
    setBaseRate(REEL_RATES[nextIdx],{announce:true});
  }
  renderRateButton();

  function slides(){return [...track.querySelectorAll('.reel-slide')];}

  // Fisher–Yates 就地洗牌：每次打开刷视频都重新乱序
  function shuffle(list){
    for(let i=list.length-1;i>0;i--){
      const j=Math.floor(Math.random()*(i+1));
      [list[i],list[j]]=[list[j],list[i]];
    }
    return list;
  }

  function setStatus(text){status.textContent=text;wakeControls();}

  // 隐藏只影响浮层，不改变视频占用的空间；Tab 聚焦控件会立即唤回。
  function isControl(target){
    return ['.reel-close','.reel-sound','.reel-fullscreen','.reel-toolbar','.reel-play','.reel-rate','.reel-shuffle','.reel-navigation','.reel-prev','.reel-next','.reel-progress','.reel-title','.reel-fav'].some(selector=>target?.closest?.(selector));
  }
  function canHideControls(){
    return !closed&&dialog.dataset.playback==='playing'&&!status.textContent&&!holding&&!holdStart&&!seeking&&!pointerDown&&!pointerOverControls&&!fullscreenBusy
      &&!isControl(document.activeElement)&&!active?.querySelector('.is-expanded');
  }
  function wakeControls(){
    clearTimeout(controlsTimer);controlsTimer=null;
    dialog.classList.remove('controls-hidden');
    if(!canHideControls())return;
    const session=sessionId;
    controlsTimer=setTimeout(()=>{controlsTimer=null;if(session===sessionId&&canHideControls())dialog.classList.add('controls-hidden');},CONTROLS_IDLE_MS);
  }
  function resetControls(){
    clearTimeout(controlsTimer);clearTimeout(wakeClickTimer);controlsTimer=null;wakeClickTimer=null;
    pointerOverControls=false;pointerDown=false;wakeTouch=null;consumeWakeClick=false;
    dialog.classList.remove('controls-hidden');
  }

  // dialog 本身不能 requestFullscreen；由其内部舞台进入原生全屏。
  const fullscreenElement=()=>document.fullscreenElement;
  const ownsFullscreen=()=>fullscreenElement()===stage;
  function renderFullscreenButton(){
    const on=ownsFullscreen();
    fullscreenButton.innerHTML=icon(on?'compress':'expand');
    fullscreenButton.setAttribute('aria-pressed',String(on));
    fullscreenButton.setAttribute('aria-label',on?'退出全屏':'全屏观看');
    fullscreenButton.title=on?'退出全屏':'全屏观看';
    fullscreenButton.disabled=fullscreenBusy;
  }
  async function exitOwnedFullscreen(){
    if(!ownsFullscreen())return;
    const exit=document.exitFullscreen?.bind(document);
    if(exit)await exit();
  }
  async function toggleFullscreen(){
    if(closed||fullscreenBusy)return;
    const session=sessionId;
    fullscreenBusy=true;renderFullscreenButton();wakeControls();cancelTap();
    try{
      if(ownsFullscreen()){await exitOwnedFullscreen();return;}
      if(fullscreenElement()){
        fullscreenNotice='请先退出当前全屏，再开启视频全屏。';setStatus(fullscreenNotice);return;
      }
      const request=stage.requestFullscreen?.bind(stage);
      if(!request){fullscreenNotice='此浏览器不支持页面全屏，当前已铺满窗口。';setStatus(fullscreenNotice);return;}
      await request();
      // 关闭或重开期间迟到的成功不得留下空白全屏；待其结束前不接受新请求。
      if(closed||session!==sessionId){await exitOwnedFullscreen();return;}
      if(fullscreenNotice&&status.textContent===fullscreenNotice)setStatus('');
      fullscreenNotice='';
    }catch{
      if(!closed&&session===sessionId){fullscreenNotice='未能进入或退出全屏，请使用浏览器全屏操作或稍后重试。';setStatus(fullscreenNotice);}
    }finally{
      fullscreenBusy=false;renderFullscreenButton();if(!closed){syncReelHeight();wakeControls();}
    }
  }
  function onFullscreenChange(){renderFullscreenButton();if(!closed){syncReelHeight();wakeControls();}}
  document.addEventListener('fullscreenchange',onFullscreenChange);
  fullscreenButton.addEventListener('click',e=>{e.stopPropagation();return toggleFullscreen();});
  renderFullscreenButton();

  dialog.addEventListener('pointerdown',e=>{
    if(closed)return;
    const hidden=dialog.classList.contains('controls-hidden');
    pointerDown=true;
    if(e.pointerType==='touch'&&hidden){
      wakeTouch={id:e.pointerId,x:e.clientX,y:e.clientY};
      cancelTap();e.stopPropagation(); // 不 preventDefault，仍允许原生上下滑动。
    }
    wakeControls();
  },true);
  dialog.addEventListener('pointermove',e=>{
    if(closed)return;
    if(wakeTouch&&Math.hypot(e.clientX-wakeTouch.x,e.clientY-wakeTouch.y)>14)wakeTouch=null;
    if(e.pointerType==='mouse')pointerOverControls=isControl(e.target);
    wakeControls();
  },{passive:true});
  const releaseControlsPointer=e=>{
    pointerDown=false;
    if(wakeTouch?.id===e.pointerId){
      consumeWakeClick=e.type!=='pointercancel'&&Math.hypot(e.clientX-wakeTouch.x,e.clientY-wakeTouch.y)<=14;
      wakeTouch=null;clearTimeout(wakeClickTimer);
      wakeClickTimer=setTimeout(()=>{consumeWakeClick=false;wakeClickTimer=null;},450);
    }
    wakeControls();
  };
  dialog.addEventListener('pointerup',releaseControlsPointer,true);
  dialog.addEventListener('pointercancel',releaseControlsPointer,true);
  dialog.addEventListener('pointerleave',()=>{pointerOverControls=false;pointerDown=false;wakeTouch=null;wakeControls();});
  dialog.addEventListener('click',e=>{
    if(consumeWakeClick){consumeWakeClick=false;clearTimeout(wakeClickTimer);cancelTap();e.preventDefault();e.stopImmediatePropagation();return;}
    if(suppressClick){suppressClick=false;clearTimeout(suppressClickTimer);cancelTap();e.preventDefault();e.stopImmediatePropagation();return;}
    wakeControls();
  },true);
  dialog.addEventListener('focusin',wakeControls);
  dialog.addEventListener('focusout',()=>{queueMicrotask(wakeControls);});
  dialog.addEventListener('keydown',e=>{wakeControls();if(e.key==='Escape'&&ownsFullscreen()){e.preventDefault();e.stopPropagation();void toggleFullscreen();}},true);

  function renderNavigation(){
    const index=items.findIndex(item=>item.id===active?.dataset.id);
    prevButton.disabled=index<=0;
    nextButton.disabled=index<0||loading||(index>=items.length-1&&exhausted);
    nextButton.title=loading?'正在载入下一条':nextButton.disabled?'已到本轮末尾':'下一条（↓）';
    countLabel.textContent=index<0?'等待视频':`${index+1} / ${items.length}${exhausted?'':' 已载入'}`;
  }

  function renderPlayback(kind){
    const video=active?.querySelector('video');
    if(video?.error)kind='error'; // 媒体失败会紧接着触发pause，不能覆盖失败反馈
    dialog.dataset.playback=video?kind:'idle';
    playButton.disabled=!video;
    const paused=!video||video.paused;
    playButton.setAttribute('aria-label',paused?'播放':'暂停');
    playButton.title=paused?'播放（空格）':'暂停（空格）';
    playButton.innerHTML=paused?icon('play'):'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14 M16 5v14" fill="none" stroke="currentColor" stroke-width="3"/></svg>';
    feedback.textContent=({paused:'已暂停',loading:'正在加载…',error:'暂时无法播放'})[kind]||'';
    wakeControls();
  }

  // ---- 声音：默认开着 ----
  // 刷视频是有意观看，声音默认打开；列表页悬停预览仍然静音。
  // 用户手动关掉后按设备记住，下次打开刷视频保持静音。
  function storedMuted(){
    try{return localStorage.getItem(SOUND_KEY)==='1';}catch{return false;}
  }
  let soundMuted=storedMuted();
  // 浏览器可能拒绝「带声音自动播放」：这时退回静音先播起来。
  // 它只是一条临时提示——用户点扬声器后按用户的选择走，不再被它挡住。
  let autoplayBlocked=false;
  let soundRetryPending=false;   // 用户手势也打不开声音时，等下一次点击再试

  function applySound(video){
    if(!video)return;
    video.muted=soundMuted;
    video.defaultMuted=soundMuted;
  }
  function renderSoundButton(){
    const muted=!soundWanted();
    soundButton.innerHTML=icon(muted?'speakerMuted':'speaker');
    soundButton.classList.toggle('is-muted',muted);
    soundButton.setAttribute('aria-label',muted?'打开声音':'静音');
    soundButton.setAttribute('aria-pressed',String(!muted));
    soundButton.title=muted?'打开声音（M）':'静音（M）';
  }
  // 界面上的「现在有没有声音」：被浏览器拦下退回静音时也算没有声音，
  // 所以用户第一次点开关永远是「打开声音」，不会点了没反应。
  const soundWanted=()=>!soundMuted&&!autoplayBlocked;
  function rememberMuted(){
    try{localStorage.setItem(SOUND_KEY,soundMuted?'1':'0');}catch{}
  }
  // 播放失败时区分「浏览器拦截自动播放」和真正的解码/网络失败：前者退回静音先播起来。
  function playVideo(video){
    if(!video)return;
    const attempt=video.play();
    if(!attempt?.catch)return;
    attempt.catch(err=>{
      if(active?.querySelector('video')!==video)return;
      if(err?.name!=='NotAllowedError')return;
      // 退回静音先播起来；声音开关保持用户的选择
      video.muted=true;
      video.defaultMuted=true;
      if(!soundMuted){
        autoplayBlocked=true;
        renderSoundButton();
        setStatus('浏览器拦截了带声音的自动播放，已先静音；点右上角扬声器恢复声音');
      }
      video.play().catch(()=>{});
    });
  }
  // 用户点了「打开声音」，但浏览器连用户手势也拒绝（例如系统禁止媒体自动播放）：
  // 保持移动端能自动播放（继续静音放下去），同时记住稍后再试，并明确提示。
  function unmuteWithGesture(video){
    if(!video)return;
    const attempt=video.play();
    if(!attempt?.catch)return;
    attempt.catch(err=>{
      if(active?.querySelector('video')!==video)return;
      if(err?.name!=='NotAllowedError')return;
      applySound(video);            // 回到用户选择的静音状态
      video.play().catch(()=>{});
      soundRetryPending=true;
      setStatus('这个浏览器仍不允许带声音播放：已继续静音播放，下次点击视频会再试一次');
    });
  }
  // 按界面上显示的状态取反，而不是按记住的偏好取反
  function toggleMuted(){setMuted(soundWanted());}
  function setMuted(next){
    soundMuted=Boolean(next);
    if(!soundMuted){if(autoplayBlocked)setStatus('');autoplayBlocked=false;}
    rememberMuted();
    for(const slide of slides())applySound(slide.querySelector('video'));
    renderSoundButton();
    // 打开声音时把当前这屏带声音重播一次：之前退回静音时那次播放是没声音的
    const video=active?.querySelector('video');
    if(!soundMuted)unmuteWithGesture(video);
    else if(video&&video.paused)playVideo(video);
  }
  // 用户手势之后浏览器仍拒绝时，记下来；下一次点击视频区域再试一次打开声音
  function retrySoundIfPending(){
    if(!soundRetryPending)return;
    soundRetryPending=false;
    const video=active?.querySelector('video');
    if(!video||soundMuted)return;
    unmuteWithGesture(video);
  }

  // ---- 收藏爱心 ----
  function renderFavorite(button,favorite,title=''){
    if(!button)return;
    button.classList.toggle('is-favorite',favorite);
    button.innerHTML=icon('heart');
    button.setAttribute('aria-label',(favorite?'取消收藏 ':'收藏 ')+String(title||''));
    button.setAttribute('aria-pressed',String(favorite));
  }
  // 双击时在点击处放一个放大淡出的爱心
  function playHeartFx(x,y){
    if(!heartFx)return;
    heartFx.style.left=x+'px';
    heartFx.style.top=y+'px';
    heartFx.classList.remove('pop');
    void heartFx.offsetWidth;      // 重排一次，保证动画能重复播放
    heartFx.classList.add('pop');
    clearTimeout(playHeartFx.timer);
    playHeartFx.timer=setTimeout(()=>heartFx.classList.remove('pop'),HEART_MS);
  }

  // 双击只负责「加入收藏」：已收藏就不重复请求，但仍给爱心反馈
  async function favoriteFromDoubleTap(slide){
    const item=items.find(x=>x.id===slide?.dataset.id);
    if(!item)return;
    if(item.favorite)return;
    await setFavorite(slide,true);
  }

  async function setFavorite(slide,favorite){
    const session=sessionId;
    const item=items.find(x=>x.id===slide?.dataset.id);
    if(!item||item.favorite===favorite)return;
    item.favorite=favorite;                    // 先本地生效，界面立即响应
    const favBtn=slide.querySelector('.reel-fav');
    renderFavorite(favBtn,favorite,item.title);
    if(favorite&&favBtn){
      favBtn.classList?.remove?.('is-fav-pop');
      void favBtn.offsetWidth;
      favBtn.classList?.add?.('is-fav-pop');
      favBtn.addEventListener?.('animationend',()=>favBtn.classList?.remove?.('is-fav-pop'),{once:true});
    }
    try{
      await api(`/api/videos/${encodeURIComponent(item.id)}`,'PATCH',{favorite});
    }catch(e){
      if(session!==sessionId)return;
      item.favorite=!favorite;                 // 失败回滚
      renderFavorite(slide.querySelector('.reel-fav'),!favorite,item.title);
      setStatus(e.message||'收藏失败');
    }
  }

  async function toggleFavorite(slide){
    const item=items.find(x=>x.id===slide.dataset.id);
    if(!item)return;
    await setFavorite(slide,!item.favorite);
  }

  // ---- 进度条 ----
  function setProgress(ratio){
    const value=Number.isFinite(ratio)?Math.max(0,Math.min(1,ratio)):0;
    progress.style.transform=`scaleX(${value})`;
  }
  function updateProgress(){
    const video=active?.querySelector('video');
    const valid=video&&Number.isFinite(video.duration)&&video.duration>0;
    const duration=valid?video.duration:0,time=valid?Math.max(0,Math.min(duration,Number(video.currentTime)||0)):0;
    timeLabel.textContent=`${formatTime(time)} / ${valid?formatTime(duration):'--:--'}`;
    progressBar.setAttribute('aria-disabled',String(!valid));
    progressBar.setAttribute('aria-valuemax',String(duration));
    progressBar.setAttribute('aria-valuenow',String(Number(time.toFixed(1))));
    progressBar.setAttribute('aria-valuetext',timeLabel.textContent);
    setProgress(valid?time/duration:0);
  }
  function formatTime(value){const n=Math.max(0,Math.floor(Number(value)||0));return n>=3600?`${Math.floor(n/3600)}:${String(Math.floor(n/60)%60).padStart(2,'0')}:${String(n%60).padStart(2,'0')}`:`${Math.floor(n/60)}:${String(n%60).padStart(2,'0')}`;}

  // ---- 长按倍速 ----
  let holdTimer=null,holding=false,holdStart=null,suppressClick=false,suppressClickTimer=null,lastFast=false,rateBeforeHold=null;
  function applyRate(rate){
    const video=active?.querySelector('video');
    if(video)video.playbackRate=rate;
  }
  function isRightHoldZone(e){
    const rect=(stage||track).getBoundingClientRect?.();
    if(!rect||!(rect.width>0))return true;
    return Number(e?.clientX)>rect.left+rect.width*HOLD_RIGHT_RATIO;
  }
  function endHold({cancel=false}={}){
    clearTimeout(holdTimer);holdTimer=null;
    clearTimeout(speedTimer);speedTimer=null;
    const wasFast=holding||(lastFast&&!cancel);
    const restoreRate=rateBeforeHold??baseRate;
    holding=false;
    holdStart=null;
    rateBeforeHold=null;
    lastFast=false;
    speedBadge?.classList.remove('show');
    wakeControls();
    if(!wasFast)return;
    // 松手：回到原倍速并继续播放（长按松手不是「暂停」）
    applyRate(restoreRate);
    if(cancel){
      clearTimeout(suppressClickTimer);suppressClickTimer=null;suppressClick=false;
      return;
    }
    const video=active?.querySelector('video');
    if(video&&video.paused)playVideo(video);
    // 抑制长按松手时浏览器补发的那次 click（否则会被当成点击暂停或切控）
    suppressClick=true;
    clearTimeout(suppressClickTimer);
    suppressClickTimer=setTimeout(()=>{suppressClick=false;suppressClickTimer=null;},400);
  }
  function startHold(x,y){
    if(holdTimer||holding)return;
    holdStart={x,y};
    wakeControls();
    lastFast=false;
    holdTimer=setTimeout(()=>{
      holdTimer=null;
      if(closed)return;
      holding=true;lastFast=true;
      clearTimeout(speedTimer);speedTimer=null;
      const video=active?.querySelector('video');
      const currentRate=Number(video?.playbackRate);
      rateBeforeHold=Number.isFinite(currentRate)&&currentRate>0?currentRate:baseRate;
      const holdRate=Math.max(FAST_RATE,rateBeforeHold);
      applyRate(holdRate);
      if(speedBadge){speedBadge.textContent=`${holdRate.toFixed(1)}× 快进中`;speedBadge.classList.add('show');}
      // 长按期间也确保在播放
      if(video&&video.paused)playVideo(video);
    },HOLD_MS);
  }

  // ---- 进度条拖动 + 大号时间气泡 ----
  let seeking=false,scrubBubble=null;
  function formatScrubTime(value){
    const n=Math.max(0,Math.floor(Number(value)||0));
    const h=Math.floor(n/3600),m=Math.floor(n/60)%60,s=n%60;
    return h>0?`${h}:${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}`:`${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}`;
  }
  function ensureScrubBubble(){
    if(scrubBubble)return scrubBubble;
    scrubBubble=stage.querySelector('.reel-scrub-bubble');
    if(!scrubBubble){
      scrubBubble=document.createElement('div');
      scrubBubble.className='reel-scrub-bubble';
      scrubBubble.setAttribute('aria-hidden','true');
      scrubBubble.hidden=true;
      stage.append(scrubBubble);
    }
    return scrubBubble;
  }
  function updateScrubBubble(time,duration,clientX,ratio){
    const bubble=ensureScrubBubble();
    bubble.textContent=`${formatScrubTime(time)} / ${formatScrubTime(duration)}`;
    bubble.hidden=false;
    bubble.classList.add('show');
    const stageRect=stage.getBoundingClientRect?.();
    if(stageRect&&stageRect.width>0&&Number.isFinite(clientX)){
      const pad=Math.min(76,stageRect.width*0.22);
      const x=Math.max(pad,Math.min(stageRect.width-pad,clientX-stageRect.left));
      bubble.style.left=`${Math.round(x)}px`;
    }else{
      const pct=Math.max(12,Math.min(88,Math.round(ratio*100)));
      bubble.style.left=`${pct}%`;
    }
  }
  function hideScrubBubble(){
    if(!scrubBubble)return;
    scrubBubble.classList.remove('show');
    scrubBubble.hidden=true;
  }
  function seekTo(clientX){
    const video=active?.querySelector('video');
    if(!video)return;
    const duration=video.duration;
    if(!Number.isFinite(duration)||duration<=0)return;
    const box=progressBar.getBoundingClientRect();
    if(!(box.width>0))return;
    const ratio=Math.max(0,Math.min(1,(clientX-box.left)/box.width));
    setProgress(ratio);
    const time=ratio*duration;
    // 正在拖动时实时更新画面与跟手时间气泡
    if(seeking){
      video.currentTime=time;
      updateScrubBubble(time,duration,clientX,ratio);
    }
  }

  // 随机刷：每个自然页只洗牌一次，追加进来的数据本身就是乱序的，
  // 且分页游标仍然正确（不会因为打乱而重复或漏掉）。
  // 每次「重新打开」刷视频会重新洗牌，所以两次进入看到的顺序不同。
  async function collect(session,requestedPage){
    const params=new URLSearchParams({limit:String(PAGE_SIZE),page:String(requestedPage),...scope.query});
    const result=await api(`/api/videos?${params}`);
    if(closed||session!==sessionId)return false;
    const incoming=Array.isArray(result.items)?result.items.slice():[];
    shuffle(incoming);
    const kept=[];
    for(const v of incoming){
      if(v.state!=='ready'||v.missing)continue;
      const known=matchesOrientation(v,orientation);
      if(known===true){kept.push(v);continue;}
      if(known===false)continue;           // 方向不符，不收录
      // 方向未知：优先用封面比例补判（旧数据的情况）
      if(await coverMatches(v,orientation,coverSrc)){kept.push(v);continue;}
      // 还没有封面、也没有宽高，通常是刚上传、服务端还没生成元数据。
      // 这种情况不能直接丢掉——否则新上传的视频永远进不了刷视频。
      // 先收进来，等播放器拿到真实尺寸后再由用户决定去留。
      if(!v.coverType)kept.push(v);
    }
    if(closed||session!==sessionId)return false;
    page=requestedPage;pages=result.pages||1;
    items.push(...kept);
    if(items.length>REEL_LIMIT)items.length=REEL_LIMIT;
    exhausted=page>=pages||items.length>=REEL_LIMIT;
    renderNavigation();return true;
  }

  // 按真实比例写入容器 CSS 变量，使手机端竖屏按画面实高羽化上下边缘而非按整屏盒子
  function syncSlideRatio(slide,w,h){
    if(landscape||!slide||!Number.isFinite(w)||!Number.isFinite(h)||w<=0||h<=0)return;
    const ratio=Math.max(0.35,Math.min(1,w/h));
    slide.style?.setProperty?.('--reel-ratio',ratio.toFixed(4));
  }

  let ambientRaf=0,ambientVfc=0,ambientVideo=null,ambientLastAt=0;
  const AMBIENT_MIN_MS=40; // ~25fps，柔和模糊背景足够流畅且省电
  // 手机端关闭 25fps 主线程 drawImage 拷贝，避免刷视频时主线程与 GPU 卡顿
  function isMobileAmbientActive(){
    return false;
  }
  function stopAmbientLoop(){
    if(ambientRaf&&typeof cancelAnimationFrame==='function'){cancelAnimationFrame(ambientRaf);}
    ambientRaf=0;
    if(ambientVfc&&ambientVideo&&typeof ambientVideo.cancelVideoFrameCallback==='function'){
      try{ambientVideo.cancelVideoFrameCallback(ambientVfc);}catch{}
    }
    ambientVfc=0;
    ambientVideo=null;
  }
  function paintAmbientFrame(slide,video){
    if(!isMobileAmbientActive()||!slide||!video)return;
    const canvas=slide.querySelector('.reel-ambient-video');
    if(!canvas||typeof canvas.getContext!=='function')return;
    const vw=Number(video.videoWidth),vh=Number(video.videoHeight);
    if(!(vw>0&&vh>0)||(video.readyState!==undefined&&video.readyState<2))return;
    const stageW=slide.clientWidth||window.innerWidth||390;
    const stageH=slide.clientHeight||window.innerHeight||844;
    const cw=240;
    const ch=Math.max(240,Math.min(560,Math.round(cw*(stageH/Math.max(1,stageW)))));
    if(canvas.width!==cw)canvas.width=cw;
    if(canvas.height!==ch)canvas.height=ch;
    const ctx=canvas.getContext('2d',{alpha:false})||canvas.getContext('2d');
    if(!ctx)return;
    const srcRatio=vw/vh,dstRatio=cw/ch;
    let sx=0,sy=0,sw=vw,sh=vh;
    if(srcRatio>dstRatio){
      sw=vh*dstRatio;
      sx=(vw-sw)/2;
    }else{
      sh=vw/dstRatio;
      sy=(vh-sh)/2;
    }
    try{
      ctx.drawImage(video,sx,sy,sw,sh,0,0,cw,ch);
      canvas.classList.add('is-ready');
    }catch{}
  }
  function startAmbientLoop(slide,video){
    stopAmbientLoop();
    paintAmbientFrame(slide,video);
    if(!isMobileAmbientActive()||!slide||slide!==active||!video||video.paused||video.ended)return;
    if(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches)return;
    if(typeof video.requestVideoFrameCallback==='function'){
      ambientVideo=video;
      const onFrame=now=>{
        ambientVfc=0;
        if(closed||slide!==active||video.paused||video.ended){ambientVideo=null;return;}
        if(now-ambientLastAt>=AMBIENT_MIN_MS){ambientLastAt=now;paintAmbientFrame(slide,video);}
        ambientVfc=video.requestVideoFrameCallback(onFrame);
      };
      ambientVfc=video.requestVideoFrameCallback(onFrame);
    }else if(typeof requestAnimationFrame==='function'){
      const onRaf=now=>{
        ambientRaf=0;
        if(closed||slide!==active||video.paused||video.ended)return;
        if(now-ambientLastAt>=AMBIENT_MIN_MS){ambientLastAt=now;paintAmbientFrame(slide,video);}
        ambientRaf=requestAnimationFrame(onRaf);
      };
      ambientRaf=requestAnimationFrame(onRaf);
    }
  }

  // 名称太长时给出缩略名：去掉首尾空白后按字符数截断
function buildSlide(v){
    const slide=document.createElement('article');
    slide.className='reel-slide';
    slide.dataset.id=v.id;
    const ambientCoverHtml=!landscape&&v.coverType?`<img class="reel-ambient" src="${coverSrc(v)}" alt="" aria-hidden="true" decoding="async">`:'';
    const ambientVideoHtml=!landscape?`<canvas class="reel-ambient-video" aria-hidden="true"></canvas>`:'';
    // 不要硬编码 muted：声音由「声音开关」在 JS 里控制（见 applySound）。
    // 显式关掉原生控制条（进度条 / 全屏按钮），沉浸观看时不该出现它们。
    slide.innerHTML=ambientCoverHtml+ambientVideoHtml+`<video class="reel-video" loop playsinline autoplay preload="none" disablepictureinpicture controlslist="nodownload nofullscreen noremoteplayback"${v.coverType?` poster="${coverSrc(v)}"`:''}></video>`
      +`<div class="reel-caption"><span class="reel-range-description"></span><span class="reel-title"></span><span class="reel-tags"></span></div>`
      +`<button class="reel-fav" type="button"></button>`
      +`<button class="reel-toggle" type="button" aria-label="播放或暂停"></button>`;
    syncSlideRatio(slide,Number(v.width),Number(v.height));
    if(!landscape&&!(Number(v.width)>0&&Number(v.height)>0)){
      const ambient=slide.querySelector('.reel-ambient');
      ambient?.addEventListener?.('load',()=>{
        if(ambient.naturalWidth>0&&ambient.naturalHeight>0)syncSlideRatio(slide,ambient.naturalWidth,ambient.naturalHeight);
      },{once:true});
    }
    // 名称太长时先显示缩略名，点一下看全名，再点一下收起
    const titleEl=slide.querySelector('.reel-title');
    slide.querySelector('.reel-range-description').textContent='范围：'+scope.label;
    const fullTitle=String(v.title||'');
    const truncatable=fullTitle.length>14;
    titleEl.textContent=fullTitle;
    if(truncatable){
      titleEl.classList.add('is-truncated');
      titleEl.setAttribute('role','button');
      titleEl.setAttribute('tabindex','0');
      titleEl.setAttribute('aria-expanded','false');
      titleEl.dataset.full=fullTitle;
      titleEl.title='点击查看完整名称';
      const toggle=()=>{
        const expanded=titleEl.classList.toggle('is-expanded');
        titleEl.setAttribute('aria-expanded',String(expanded));
        titleEl.title=expanded?'点击收起名称':'点击查看完整名称';
        wakeControls();
      };
      titleEl.addEventListener('click',e=>{e.stopPropagation();toggle();});
      titleEl.addEventListener('keydown',e=>{
        if(titleEl.classList.contains('is-expanded')&&['ArrowUp','ArrowDown','PageUp','PageDown','Home','End'].includes(e.key)){e.stopPropagation();return;}
        if(e.key==='Enter'||e.key===' '){e.preventDefault();e.stopPropagation();toggle();}
      });
    }
    // 标签半透明显示在名称下面
    const tags=Array.isArray(v.tags)?v.tags.filter(Boolean):[];
    const holder=slide.querySelector('.reel-tags');
    if(tags.length){
      holder.innerHTML=tags.map(t=>`<span class="reel-tag">#${escapeHtml(t)}</span>`).join('');
    }else{
      holder.remove();
    }
    // 右下角收藏爱心
    const fav=slide.querySelector('.reel-fav');
    renderFavorite(fav,Boolean(v.favorite),v.title);
    // 进度条跟随播放
    const video=slide.querySelector('video');
    applySound(video);            // 新建的每一屏都跟随当前的静音开关
    for(const [event,kind] of [['playing','playing'],['pause','paused'],['waiting','loading'],['stalled','loading'],['error','error']])video.addEventListener(event,()=>{
      if(slide!==active)return;
      if(event==='playing')startAmbientLoop(slide,video);
      else if(event==='pause'||event==='error')stopAmbientLoop();
      renderPlayback(kind);
      if(kind==='error')setStatus('这个视频暂时无法播放，请切换下一条');
    });
    video.addEventListener('timeupdate',()=>{
      if(slide!==active)return;
      if(video.paused||!slide.querySelector('.reel-ambient-video')?.classList?.contains('is-ready'))paintAmbientFrame(slide,video);
      updateProgress();
    });
    video.addEventListener('durationchange',()=>{if(slide===active)updateProgress();});
    video.addEventListener('loadeddata',()=>{if(slide===active)paintAmbientFrame(slide,video);});
    video.addEventListener('seeked',()=>{if(slide===active)paintAmbientFrame(slide,video);});
    video.addEventListener('loadedmetadata',()=>{
      syncSlideRatio(slide,video.videoWidth,video.videoHeight);
      // 从释放状态回来时，接上上次看到的位置
      const pending=Number(video.dataset.pendingSeek||0);
      if(pending>0.2){
        delete video.dataset.pendingSeek;
        try{video.currentTime=pending;}catch{}
      }
      if(slide===active)updateProgress();
    });
    video.addEventListener('ended',()=>{
      if(slide===active){stopAmbientLoop();setProgress(0);}
    });
    return slide;
  }

  // 观察器必须在建 slide 之前就绪：ensureSlide() 会用它
  const observer=new IntersectionObserver(entries=>{
    if(closed)return;
    for(const entry of entries){
      if(entry.isIntersecting&&entry.intersectionRatio>=0.6)activate(entry.target);
    }
  },{root:track,threshold:[0.6]});

  function ensureSlide(index){
    const existing=track.children[index];
    if(existing)return existing;
    if(!items[index])return null;
    const slide=buildSlide(items[index]);
    track.append(slide);
    // 关键：新建的每一屏都要加入观察，否则滑到它时不会自动播放
    observer.observe(slide);
    return slide;
  }

  // 给某一屏挂上媒体地址。record=true 表示这次是「因为要播」而加载，
  // 会把恢复位置的字标记清掉；预加载走到这里则保留字标记。
  function loadVideo(slide,{record=false}={}){
    const video=slide.querySelector('video');
    if(video.dataset.loaded)return video;
    video.dataset.loaded='1';
    video.preload='auto';
    applySound(video);            // 先定好声音再给地址，避免播出一瞬间才切换
    const item=items.find(x=>x.id===slide.dataset.id);
    const resume=Number(video.dataset.resume||0);
    video.dataset.resume='0';
    if(record||resume>0.2){
      // 只有真的要播这一屏时才需要恢复到上次的位置
      video.dataset.pendingSeek=String(resume);
    }
    video.src=mediaSrc(item||{id:slide.dataset.id});
    return video;
  }

  // 手机上浏览器的解码器数量有限（通常几个到十几个）。
  // 滑过的每一屏如果都留着 src，就会一直占着解码器和缓冲，
  // 滑动越久越卡。这里把远离当前屏的媒体释放掉，并记住播放位置以便回来时接上。
  function releaseFarMedia(center){
    const slidesAll=slides();
    for(let i=0;i<slidesAll.length;i++){
      const slide=slidesAll[i];
      if(Math.abs(i-center)<=KEEP_RANGE)continue;
      const video=slide.querySelector('video');
      if(!video||!video.dataset.loaded)continue;
      if(video.currentTime>0.2)video.dataset.resume=String(video.currentTime);
      video.pause();
      video.removeAttribute('src');   // 关键：释放解码器与缓冲
      video.load();
      delete video.dataset.loaded;
      delete video.dataset.pendingSeek;
      slide.querySelector('.reel-ambient-video')?.classList?.remove('is-ready');
    }
  }

  function saveProgress(video,id,{force=false}={}){
    if(!video||!id)return;
    const time=video.currentTime;
    if(!Number.isFinite(time)||time<0)return;
    if(!force&&Math.abs(time-lastSaved)<SAVE_INTERVAL)return;
    lastSaved=time;
    api(`/api/videos/${encodeURIComponent(id)}`,'PATCH',{progress:video.ended?0:time}).catch(()=>{});
  }

  function activate(slide){
    if(active===slide)return;
    cancelTap();
    stopAmbientLoop();
    // 离开上一屏：暂停并回写进度
    if(active){
      const prevVideo=active.querySelector('video');
      prevVideo?.pause();
      saveProgress(prevVideo,active.dataset.id,{force:true});
      active.classList.remove('is-active');
    }
    active=slide;
    if(!slide)return;
    // 换屏时回到原倍速、清掉长按与拖拽状态、进度条归零
    endHold({cancel:true});
    seeking=false;
    progressBar.classList.remove('is-scrubbing');
    hideScrubBubble();
    setProgress(0);
    slide.classList.add('is-active');
    const video=loadVideo(slide,{record:true});
    applyRate(baseRate);
    renderPlayback('loading');updateProgress();
    playVideo(video);
    paintAmbientFrame(slide,video);
    if(!video.paused)startAmbientLoop(slide,video);
    const index=slides().indexOf(slide);
    // 释放远离当前屏的媒体，避免解码器越积越多导致越滑越卡
    releaseFarMedia(index);
    // 有声音时显示总进度；被浏览器拦截静音时保留上面的提示，不覆盖
    if(!autoplayBlocked)setStatus('');
    renderNavigation();
    // 预建后面几屏，滑动时不会卡
    for(let i=index+1;i<=index+PRELOAD_AHEAD;i++)ensureSlide(i);
    // 接近末尾时继续取下一页
    if(!exhausted&&!loading&&index>=slides().length-2)void loadMore();
  }

  async function loadMore(){
    if(closed||loading||exhausted)return;
    const session=sessionId;
    loading=true;renderNavigation();
    try{
      const before=items.length;
      do{if(!await collect(session,page+1))return;}while(items.length===before&&!exhausted);
      if(items.length>before)for(let i=before;i<items.length;i++)ensureSlide(i);
    }catch(e){if(session===sessionId&&!closed)setStatus(e.message||'下一条载入失败，请重试');}
    finally{if(session===sessionId&&!closed){loading=false;renderNavigation();}}
  }

  // observer 在 ensureSlide 之前已声明（见上），这里不再重复定义

  // 让容器高度等于「真正看得见的高度」：
  // 有些手机浏览器地址栏是覆盖式的，此时 100dvh 会比视觉视口高，视频就会露不全。
  let viewportBound=false;
  function syncReelHeight(){
    const viewport=window.visualViewport;
    const height=viewport?viewport.height:window.innerHeight;
    if(height>0)dialog.style.setProperty('--reel-h',`${Math.round(height)}px`);
  }
  function bindViewport(){
    if(viewportBound)return;
    viewportBound=true;
    syncReelHeight();
    window.addEventListener('resize',syncReelHeight);
    window.visualViewport?.addEventListener('resize',syncReelHeight);
    window.visualViewport?.addEventListener('scroll',syncReelHeight);
  }
  function unbindViewport(){
    if(!viewportBound)return;
    viewportBound=false;
    window.removeEventListener('resize',syncReelHeight);
    window.visualViewport?.removeEventListener('resize',syncReelHeight);
    window.visualViewport?.removeEventListener('scroll',syncReelHeight);
    dialog.style.removeProperty('--reel-h');
  }

  // 手机地址栏收放会改变轨道高度，重新对齐当前屏，避免停在两屏之间
  if(typeof ResizeObserver==='function'){
    new ResizeObserver(()=>{
      if(closed||!active)return;
      const index=slides().indexOf(active);
      if(index<0)return;
      // 同步对齐，不能留下稍后覆盖用户下一条滚动的旧任务。
      track.scrollTop=index*track.clientHeight;
    }).observe(track);
  }

  function stopAll({release=false}={}){
    stopAmbientLoop();
    for(const slide of slides()){
      const video=slide.querySelector('video');
      if(!video)continue;
      video.pause();
      if(slide===active)saveProgress(video,slide.dataset.id,{force:true});
      if(release){
        video.removeAttribute('src');
        video.load();
        delete video.dataset.loaded;
        delete video.dataset.pendingSeek;
      }
    }
    clearInterval(saveTimer);
    saveTimer=null;
  }

  async function open(){
    if(!closed)return;
    const selected=getScope()||{};
    // 只接收已支持的筛选字段；复制字符串，不能沿用主列表的页码或可变对象。
    const query=selected.query||{};
    scope={name:String(selected.name||'全库'),label:String(selected.label||'全库'),query:Object.fromEntries(['view','group','q','sort','tag'].filter(key=>typeof query[key]==='string').map(key=>[key,query[key]]))};
    const modeLabel=dialog.querySelector('.reel-mode');
    modeLabel.textContent=`${landscape?'横屏':'竖屏'} · ${scope.name}`;
    modeLabel.title=`${landscape?'刷横屏':'刷竖屏视频'} · 范围：${scope.label}`;
    modeLabel.setAttribute('aria-label',modeLabel.title);
    closed=false;
    const session=++sessionId;
    resetControls();renderFullscreenButton();
    items=[];page=1;pages=1;exhausted=false;active=null;lastSaved=0;loading=true;
    // 每次打开都重新给「带声音播放」一次机会；用户手动静音的选择仍然保留
    autoplayBlocked=false;
    soundRetryPending=false;
    renderSoundButton();
    track.replaceChildren();
    renderNavigation();renderPlayback('idle');updateProgress();
    setStatus(`正在载入${scope.label}…`);
    dialog.showModal();
    bindViewport();
    // 手机上真正滚动的是根元素，只锁 body 挡不住；两个都锁（对假 DOM 做保护）
    previousRootOverflow=document.documentElement?.style?.overflow||'';previousBodyOverflow=document.body.style.overflow||'';
    if(document.documentElement?.style)document.documentElement.style.overflow='hidden';
    document.body.style.overflow='hidden';   // 锁住背后的列表页，避免滑动时把视频顶出屏幕
    track.focus();
    try{
      if(!await collect(session,1))return;
      while(!items.length&&!exhausted){if(!await collect(session,page+1))return;}
    }catch(e){
      if(session===sessionId&&!closed)setStatus(e.message||'载入失败');
      return;
    }finally{if(session===sessionId&&!closed){loading=false;renderNavigation();}}
    if(closed||session!==sessionId)return;
    if(!items.length){
      setStatus(`${scope.label}里还没有${landscape?'横屏':'竖屏'}视频`);
      return;
    }
    // 先建首屏并预建后面几屏（ensureSlide 会各自加入观察），再激活首屏
    for(let i=0;i<=PRELOAD_AHEAD;i++)if(!ensureSlide(i))break;
    activate(track.children[0]);
    track.scrollTop=0;
    saveTimer=setInterval(()=>{
      if(!active)return;
      const video=active.querySelector('video');
      saveProgress(video,active.dataset.id);
    },SAVE_INTERVAL*1000);
  }

  function close(){
    if(closed)return;
    closed=true;
    sessionId++;
    clearTimeout(speedTimer);speedTimer=null;
    clearTimeout(wheelResetTimer);wheelResetTimer=null;wheelAccum=0;wheelCooldownUntil=0;
    stopAmbientLoop();
    resetControls();
    void exitOwnedFullscreen().catch(()=>{});
    cancelTap();
    endHold({cancel:true});
    seeking=false;
    progressBar.classList.remove('is-scrubbing');
    hideScrubBubble();
    stopAll({release:true});
    for(const slide of slides())observer.unobserve(slide);
    track.replaceChildren();
    items=[];
    active=null;loading=false;renderNavigation();renderPlayback('idle');updateProgress();
    unbindViewport();
    if(document.documentElement?.style)document.documentElement.style.overflow=previousRootOverflow;
    document.body.style.overflow=previousBodyOverflow;
    dialog.close();
    // 进度变了，让列表刷新一次
    try{refresh();}catch{}
  }

  async function step(direction){
    cancelTap();
    const list=slides();
    const index=list.indexOf(active);
    if(index<0)return;
    const session=sessionId,current=active;
    if(direction>0&&index+direction>=items.length&&!exhausted)await loadMore();
    if(closed||session!==sessionId||active!==current)return;
    const next=track.children[index+direction]||ensureSlide(index+direction);
    if(!next)return;
    if(!observer)return;
    observer.observe(next);
    next.scrollIntoView({block:'start',behavior:window.matchMedia?.('(prefers-reduced-motion: reduce)').matches?'auto':'smooth'});
  }

  track.addEventListener('scroll',()=>{
    if(exhausted||loading)return;
    const nearEnd=track.scrollTop+track.clientHeight*2>=track.scrollHeight;
    if(nearEnd)void loadMore();
  },{passive:true});

  // 桌面滚轮防抖/阈值控制：单次拨动稳定切一条，防止惯性连跳两屏或拖沓卡半格
  let wheelCooldownUntil=0,wheelAccum=0,wheelResetTimer=null;
  const WHEEL_THRESHOLD=36,WHEEL_COOLDOWN_MS=420;
  track.addEventListener('wheel',e=>{
    if(closed||!active||e.ctrlKey||e.target?.closest?.('.reel-title.is-expanded'))return;
    let dy=Number(e.deltaY)||0;
    if(e.deltaMode===1)dy*=40;
    else if(e.deltaMode===2)dy*=track.clientHeight||800;
    if(!dy)return;
    e.preventDefault?.();
    const now=Date.now();
    if(now<wheelCooldownUntil){wheelAccum=0;return;}
    if(wheelAccum&&Math.sign(dy)!==Math.sign(wheelAccum))wheelAccum=0;
    wheelAccum+=dy;
    clearTimeout(wheelResetTimer);
    wheelResetTimer=setTimeout(()=>{wheelAccum=0;wheelResetTimer=null;},160);
    if(Math.abs(wheelAccum)>=WHEEL_THRESHOLD){
      const dir=wheelAccum>0?1:-1;
      wheelAccum=0;
      clearTimeout(wheelResetTimer);wheelResetTimer=null;
      wheelCooldownUntil=now+WHEEL_COOLDOWN_MS;
      wakeControls();
      void step(dir);
    }
  },{passive:false});

  // 单击/双击共用同一个点击处理：
  // 双击（间隔 < DOUBLE_TAP_MS）→ 加入收藏 + 爱心特效；单击才切换播放/暂停。
  let firstTap=null,lastTapAt=0;
  function cancelTap(){clearTimeout(firstTap);firstTap=null;lastTapAt=0;}
  function togglePlayFromTap(slide){
    if(slide!==active)return;
    const video=slide?.querySelector('video');
    if(!video)return;
    if(video.paused)playVideo(video);else video.pause();
  }
  track.addEventListener('click',e=>{
    const fav=e.target.closest('.reel-fav');
    if(fav){e.stopPropagation();void toggleFavorite(fav.closest('.reel-slide'));return;}
    if(e.target.closest('.reel-title'))return;       // 名称自带点击（展开/收起）
    if(!e.target.closest('.reel-toggle'))return;
    if(holding)return;              // 长按中途
    if(suppressClick){suppressClick=false;clearTimeout(suppressClickTimer);suppressClickTimer=null;return;}   // 长按松手补发的那次 click
    const slide=e.target.closest('.reel-slide');
    if(!slide)return;
    const now=Date.now();
    if(now-lastTapAt<DOUBLE_TAP_MS){
      // 双击：取消待执行的单击，改为收藏
      clearTimeout(firstTap);
      firstTap=null;
      lastTapAt=0;
      playHeartFx(e.clientX,e.clientY);
      void favoriteFromDoubleTap(slide);
      return;
    }
    lastTapAt=now;
    const session=sessionId;
    firstTap=setTimeout(()=>{firstTap=null;lastTapAt=0;if(session===sessionId&&active===slide)togglePlayFromTap(slide);},DOUBLE_TAP_MS);
  });

  // 长按屏幕右侧倍速：按住右侧 360ms 进入 2.0× 快进，松手恢复原倍速；滑动则取消（避免误触发）
  track.addEventListener('pointerdown',e=>{
    if(e.pointerType==='mouse'&&e.button!==0)return;
    if(isControl(e.target))return;
    if(!e.target?.closest?.('.reel-toggle'))return; // 只有视频画面参与长按；控件各自处理
    retrySoundIfPending();                       // 上次手势没打开声音，这次点击再试
    if(!isRightHoldZone(e))return;               // 仅右侧区域（> 62% 宽度）触发长按快进
    startHold(e.clientX,e.clientY);
  });
  track.addEventListener('pointermove',e=>{
    if(!holdStart&&!holding)return;
    if(holdStart){
      const moved=Math.hypot(e.clientX-holdStart.x,e.clientY-holdStart.y);
      const limit=holding?HOLD_ACTIVE_MOVE_PX:HOLD_PRE_MOVE_PX;
      if(holding?moved>limit:moved>=limit)endHold();
    }
  });
  // 阻止长按触发系统右键/选区菜单
  const preventReelContextMenu=e=>{
    if(holding||holdStart||e.target?.closest?.('.reel-toggle')||e.target?.closest?.('.reel-video')||e.target?.closest?.('.reel-progress')){
      e.preventDefault();
    }
  };
  stage.addEventListener('contextmenu',preventReelContextMenu);
  track.addEventListener('contextmenu',preventReelContextMenu);
  // 进度条拖动：按下即定位，移动跟随并显示时间气泡，松手生效隐藏气泡；不让事件冒泡到 track（否则会触发长按或点击暂停）
  progressBar.addEventListener('pointerdown',e=>{
    e.stopPropagation();e.preventDefault();
    seeking=true;
    progressBar.classList.add('is-scrubbing');
    progressBar.setPointerCapture?.(e.pointerId);
    seekTo(e.clientX);
  });
  progressBar.addEventListener('pointermove',e=>{
    if(!seeking)return;
    e.stopPropagation();
    seekTo(e.clientX);
  });
  const endSeek=e=>{
    if(!seeking)return;
    seeking=false;
    progressBar.classList.remove('is-scrubbing');
    hideScrubBubble();
    wakeControls();
    e?.stopPropagation?.();
    const video=active?.querySelector('video');
    if(!video)return;
    const duration=video.duration;
    if(!Number.isFinite(duration)||duration<=0)return;
    const box=progressBar.getBoundingClientRect();
    if(!(box.width>0))return;
    const ratio=Math.max(0,Math.min(1,((e?.clientX??box.right)-box.left)/box.width));
    video.currentTime=ratio*duration;
    updateProgress();
  };
  progressBar.addEventListener('pointerup',endSeek);
  progressBar.addEventListener('pointercancel',endSeek);
  progressBar.addEventListener('lostpointercapture',endSeek);
  progressBar.addEventListener('contextmenu',e=>e.preventDefault());
  progressBar.addEventListener('click',e=>e.stopPropagation());
  progressBar.addEventListener('keydown',e=>{
    const video=active?.querySelector('video');
    if(!['ArrowLeft','ArrowRight','Home','End'].includes(e.key))return;
    e.preventDefault();e.stopPropagation();
    if(!video||!Number.isFinite(video.duration)||video.duration<=0)return;
    const target=e.key==='Home'?0:e.key==='End'?video.duration:video.currentTime+(e.key==='ArrowRight'?5:-5);
    video.currentTime=Math.max(0,Math.min(video.duration,target));updateProgress();
  });
  const releaseHold=()=>endHold();
  for(const name of ['pointerup','pointercancel','pointerleave','lostpointercapture']){
    track.addEventListener(name,releaseHold);
  }
  window.addEventListener('blur',releaseHold);

  function seekBy(deltaSeconds){
    const video=active?.querySelector('video');
    if(!video||!Number.isFinite(video.duration)||video.duration<=0)return;
    video.currentTime=Math.max(0,Math.min(video.duration,(Number(video.currentTime)||0)+deltaSeconds));
    updateProgress();
    wakeControls();
  }
  function reshuffle(){
    if(closed||loading)return;
    if(items.length<2){setStatus('当前范围内没有更多可洗牌的视频');return;}
    cancelTap();
    stopAmbientLoop();
    endHold({cancel:true});
    const currentId=active?.dataset?.id;
    for(const slide of slides()){
      const v=slide.querySelector('video');
      if(v){
        v.pause();
        if(slide===active)saveProgress(v,slide.dataset.id,{force:true});
        v.removeAttribute('src');
        v.load();
      }
      observer.unobserve(slide);
    }
    shuffle(items);
    if(currentId&&items[0]?.id===currentId&&items.length>1)[items[0],items[1]]=[items[1],items[0]];
    track.replaceChildren();
    active=null;
    for(let i=0;i<=PRELOAD_AHEAD;i++)if(!ensureSlide(i))break;
    activate(track.children[0]);
    track.scrollTop=0;
    wakeControls();
  }
  function handleReelShortcut(e){
    if(e.ctrlKey||e.metaKey||e.altKey)return false;
    const key=String(e.key||'');
    const lower=key.toLowerCase();
    if(key==='ArrowLeft'||key==='ArrowRight'){
      if(e.target?.closest?.('.reel-progress')||e.target?.closest?.('.reel-title')?.classList?.contains('is-expanded'))return false;
      e.preventDefault();seekBy(key==='ArrowRight'?5:-5);return true;
    }
    if(key==='['||key===']'){e.preventDefault();stepRate(key===']'?1:-1);return true;}
    if(lower==='f'){e.preventDefault();void toggleFullscreen();return true;}
    if(lower==='l'){e.preventDefault();if(active)void toggleFavorite(active);return true;}
    if(lower==='r'){e.preventDefault();reshuffle();return true;}
    return false;
  }

  track.addEventListener('keydown',e=>{
    if(e.key===' '&&(e.target.closest('.reel-title')||e.target.closest('.reel-fav')))return;
    if(e.key==='ArrowDown'||e.key==='PageDown'){e.preventDefault();step(1);}
    else if(e.key==='ArrowUp'||e.key==='PageUp'){e.preventDefault();step(-1);}
    else if(e.key==='m'||e.key==='M'){e.preventDefault();toggleMuted();}
    else if(e.key===' '){e.preventDefault();const video=active?.querySelector('video');if(video){if(video.paused)playVideo(video);else video.pause();}}
    else handleReelShortcut(e);
  });

  playButton.addEventListener('click',e=>{e.stopPropagation();cancelTap();togglePlayFromTap(active);});
  rateButton?.addEventListener('click',e=>{e.stopPropagation();cycleRate();});
  shuffleButton?.addEventListener('click',e=>{e.stopPropagation();reshuffle();});
  prevButton.addEventListener('click',async e=>{e.stopPropagation();if(!prevButton.disabled)await step(-1);});
  nextButton.addEventListener('click',async e=>{e.stopPropagation();if(!nextButton.disabled)await step(1);});
  dialog.addEventListener('keydown',e=>{
    if(e.target===track||e.target.closest('.reel-track')||e.target.closest('.reel-progress'))return;
    if(e.key==='ArrowUp'||e.key==='ArrowDown'){e.preventDefault();void step(e.key==='ArrowDown'?1:-1);}
    else if(e.key==='m'||e.key==='M'){e.preventDefault();toggleMuted();}
    else handleReelShortcut(e);
  });

  // 右上角扬声器：默认开着；关掉后按设备记住
  soundButton.addEventListener('click',e=>{e.stopPropagation();toggleMuted();});
  renderSoundButton();

  dialog.querySelector('.reel-close').addEventListener('click',close);
  dialog.addEventListener('close',()=>{if(!closed)close();});
  dialog.addEventListener('cancel',e=>{e.preventDefault();if(ownsFullscreen()){void toggleFullscreen();return;}close();});

  return {
    open,close,get isOpen(){return !closed;},
    // 自动化测试入口：无头浏览器跑不动时，测试用假 DOM 直接验证声音行为（见 tests/reel-sound.test.mjs）
    _test:{buildSlide,loadVideo,playVideo,activate,setMuted,retrySound:retrySoundIfPending,get soundMuted(){return soundMuted;},get active(){return active;}}
  };
}

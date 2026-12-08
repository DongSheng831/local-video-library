import {api,initSession,isLanSession} from './api.js';
import {fillIcons,icon,escapeHtml,bytes,duration,toast} from './ui.js';
import {setupUploads,extractPreview,setupCoverPicker} from './upload.js';
import {setupPlayer,attachPreviews,stopPreview} from './player.js';
import {createPaginationRenderer} from './pagination.js';
import {parseTagInput,mergeTags,suggestedTags,tagLabel,fillTagSuggestions,MAX_TAG_LENGTH} from './tags.js';
import {setupReel} from './reel.js';
import {applyJustifiedLayout} from './image-layout.js';

const $=id=>document.getElementById(id);
// 视频卡片与图片库共用同一套「对齐行」排版：每行铺满宽度，
// 卡片形状跟随画面比例（竖屏是竖卡片），这样封面不会出现大片黑边。
let layoutFrame=0;
// 舒适档沿用原来的420目标行高，避免桌面竖屏封面被密度切换功能缩小。
const videoDensities={compact:[320,220,180],comfortable:[420,420,420],large:[560,560,560]};
let videoDensity='comfortable';
try{const saved=globalThis.localStorage?.getItem('yingku.videoDensity');if(Object.hasOwn(videoDensities,saved))videoDensity=saved;}catch{}
const videoDensityButtons=$('video-density-controls')?.querySelectorAll('[data-density]')||[];
function renderVideoDensity(){for(const button of videoDensityButtons)button.setAttribute('aria-pressed',String(button.dataset.density===videoDensity));}
for(const button of videoDensityButtons)button.onclick=()=>{
  const next=button.dataset.density;if(!Object.hasOwn(videoDensities,next))return;
  videoDensity=next;try{globalThis.localStorage?.setItem('yingku.videoDensity',next);}catch{}
  stopPreview();renderVideoDensity();relayout();
};
renderVideoDensity();
function relayout(){
  const grid=$('video-grid');
  if(!grid||typeof applyJustifiedLayout!=='function')return 0;
  const width=typeof window!=='undefined'?window.innerWidth:1440;
  const count=applyJustifiedLayout(grid,{target:videoDensities[videoDensity][width<=900?0:width<=1050?1:2],minWidth:width<=900?160:144,mixOrientation:true});
  // 视频资料放在封面下方，行的封面比例继续由共用排版算法决定。
  for(const card of grid.querySelectorAll('[data-ratio]')){const thumb=card.querySelector('.thumbnail');if(thumb)thumb.style.aspectRatio=card.style.aspectRatio;}
  return count;
}
// 封面加载后才拿得到真实比例，此时把卡片比例修正过来并重排一次
function scheduleRelayout(){
  if(typeof requestAnimationFrame!=='function'){relayout();return;}
  cancelAnimationFrame(layoutFrame);
  layoutFrame=requestAnimationFrame(()=>relayout());
}
function syncCardRatio(image){
  const card=image?.closest?.('.video-card');
  if(!card)return;
  const ratio=Number(image.naturalWidth)/Number(image.naturalHeight);
  if(!Number.isFinite(ratio)||ratio<=0)return;
  card.dataset.orient=ratio<1.05?'portrait':'landscape';
  const rounded=ratio.toFixed(4);
  if(card.dataset.ratio===rounded)return;
  card.dataset.ratio=rounded;
  scheduleRelayout();
}
const state={view:'all',group:'',q:'',tag:'',orientation:'',sort:'newest',page:1,pages:1,groups:[],tags:[],items:[],selected:new Set(),selecting:false,lastSelectedId:null,tagsExpanded:false,editing:null,editingGroup:null,draftTags:[],heroVideo:null,heroSource:'all',heroCandidates:[],heroSelectedByView:{all:null,favorites:null,recent:null},libraryTotal:0,favoritesTotal:0,recentTotal:0};
const HERO_COLLAPSED_KEYS={all:'yingku.heroCollapsed',favorites:'yingku.favoritesHeroCollapsed',recent:'yingku.recentHeroCollapsed'};
const heroCollapsedByView={all:false,favorites:false,recent:false};
try{
  for(const [k,storageKey] of Object.entries(HERO_COLLAPSED_KEYS))heroCollapsedByView[k]=globalThis.localStorage?.getItem(storageKey)==='1';
}catch{}
function isHeroView(view=state.view){return Object.hasOwn(HERO_COLLAPSED_KEYS,view);}
function heroViewKey(view=state.view){return isHeroView(view)?view:'all';}
function isFavoritesHero(){return state.view==='favorites';}
function isRecentHero(){return state.view==='recent';}
function isMobileTouchViewport(){
  const w=Number(window?.innerWidth)||1440;
  const coarse=Boolean(window?.matchMedia?.('(pointer: coarse)')?.matches);
  return w<=820||coarse;
}
function getPageScrollTop(){
  return Number(window?.scrollY??document.documentElement?.scrollTop??0)||0;
}
function hasMobileOverlayOpen(){
  return Boolean(hasOpenPopover()||document.querySelector?.('dialog[open]')||document.body?.classList?.contains?.('mobile-sheet-open')||document.body?.classList?.contains?.('mobile-search-open'));
}
function preferredAllHeroOrientation(){
  return isMobileTouchViewport()?'portrait':'landscape';
}
function matchesHeroOrientation(v,orient){
  const w=Number(v?.width),h=Number(v?.height);
  if(!(Number.isFinite(w)&&Number.isFinite(h)&&w>0&&h>0))return orient==='landscape';
  return orient==='portrait'?h>w:w>=h;
}
let lastAllHeroOrientation=preferredAllHeroOrientation();
const HERO_ALL_SEEN_KEY='yingku.allHeroSeen';
function readAllHeroSeen(){
  try{
    const parsed=JSON.parse(globalThis.localStorage?.getItem(HERO_ALL_SEEN_KEY)||'[]');
    return Array.isArray(parsed)?parsed.filter(Boolean):[];
  }catch{return [];}
}
function recordAllHeroShown(id,candidates=[]){
  if(!id)return;
  const candidateIds=new Set((candidates||[]).map(item=>item?.id).filter(Boolean));
  let seen=readAllHeroSeen().filter(item=>item!==id);
  if(candidateIds.size>1&&[...candidateIds].every(cid=>cid===id||seen.includes(cid)))seen=[];
  seen.push(id);
  if(seen.length>48)seen=seen.slice(-48);
  try{globalThis.localStorage?.setItem(HERO_ALL_SEEN_KEY,JSON.stringify(seen));}catch{}
}
function shuffleCopy(list){
  const copy=[...list];
  for(let i=copy.length-1;i>0;i--){
    const j=Math.floor(Math.random()*(i+1));
    [copy[i],copy[j]]=[copy[j],copy[i]];
  }
  return copy;
}
function orderFreshAllHero(list){
  if(!Array.isArray(list)||list.length<=1)return list?[...list]:[];
  const seen=readAllHeroSeen();
  const seenSet=new Set(seen);
  const lastId=seen.at(-1);
  const unseen=[],rest=[],last=[];
  for(const item of list){
    if(item.id===lastId&&list.length>1)last.push(item);
    else if(!seenSet.has(item.id))unseen.push(item);
    else rest.push(item);
  }
  return [...shuffleCopy(unseen),...shuffleCopy(rest),...last];
}
function isHeroCollapsed(view=state.view){return Boolean(heroCollapsedByView[heroViewKey(view)]);}
function setHeroCollapsed(next,view=state.view){
  const key=heroViewKey(view),flag=Boolean(next);
  heroCollapsedByView[key]=flag;
  try{globalThis.localStorage?.setItem(HERO_COLLAPSED_KEYS[key],flag?'1':'0');}catch{}
}
const HERO_QUAD_SECONDS=15;
let heroPreviewTimer=null,heroPreviewTicket=0,heroPreviewVideoId=null,heroPreviewMode=null,heroQuadVideos=[],wasStageMode=false,heroTransitionTimer=null,libraryEnterTimer=null,heroSwitchTimer=null,heroWheelLockUntil=0;
const recentHeroIds=new Set();
function canAnimateHero(){
  return typeof window!=='undefined'&&typeof window.getComputedStyle==='function'&&!window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
}
function clearHeroTransition(){
  globalThis.clearTimeout?.(heroTransitionTimer);heroTransitionTimer=null;
  globalThis.clearTimeout?.(libraryEnterTimer);libraryEnterTimer=null;
  globalThis.clearTimeout?.(heroSwitchTimer);heroSwitchTimer=null;
  $('continue-hero')?.classList?.remove?.('is-collapsing','is-entering','is-switching-next','is-switching-prev');
  document.body?.classList?.remove?.('is-library-entering');
}
function collapseHeroWithMotion(afterCollapse){
  stopHeroPreview();
  clearHeroTransition();
  setHeroCollapsed(true);
  const hero=$('continue-hero');
  const finish=()=>{
    clearHeroTransition();
    renderContinueHero();
    if(canAnimateHero()){
      document.body?.classList?.add?.('is-library-entering');
      libraryEnterTimer=setTimeout(()=>document.body?.classList?.remove?.('is-library-entering'),420);
    }
    afterCollapse?.();
  };
  if(hero&&!hero.hidden&&canAnimateHero()){
    hero.classList?.add?.('is-collapsing');
    heroTransitionTimer=setTimeout(finish,240);
    return;
  }
  finish();
}
function expandHeroWithMotion(){
  clearHeroTransition();
  setHeroCollapsed(false);
  renderContinueHero();
  const hero=$('continue-hero');
  if(hero&&!hero.hidden&&canAnimateHero()){
    hero.classList?.add?.('is-entering');
    heroTransitionTimer=setTimeout(()=>hero.classList?.remove?.('is-entering'),380);
  }
}
function isStageModeActive(){
  return Boolean(shouldShowContinueHero()&&state.heroVideo&&!isHeroCollapsed()&&!state.selecting);
}
function selectHeroById(id,direction=0){
  if(!id)return;
  const target=state.heroCandidates.find(item=>item.id===id);
  if(!target||target.id===state.heroVideo?.id)return;
  stopHeroPreview();
  state.heroSelectedByView[heroViewKey()]=target.id;
  state.heroVideo=target;
  state.heroSource=isRecentHero()?'recent':isFavoritesHero()?(recentHeroIds.has(target.id)?'recent':'latest'):'all';
  if(heroViewKey()==='all')recordAllHeroShown(target.id,state.heroCandidates);
  renderContinueHero();
  const hero=$('continue-hero');
  if(direction!==0&&hero&&!hero.hidden&&canAnimateHero()){
    clearTimeout(heroSwitchTimer);heroSwitchTimer=null;
    hero.classList?.remove?.('is-switching-next','is-switching-prev');
    void hero.offsetWidth;
    const cls=direction>0?'is-switching-next':'is-switching-prev';
    hero.classList?.add?.(cls);
    heroSwitchTimer=setTimeout(()=>hero.classList?.remove?.(cls),280);
  }
}
function stepHero(delta){
  const list=state.heroCandidates||[];
  if(list.length<=1)return false;
  const currentIndex=list.findIndex(item=>item.id===state.heroVideo?.id);
  const base=currentIndex>=0?currentIndex:0;
  const step=delta>=0?1:-1;
  const nextIndex=(base+step+list.length)%list.length;
  selectHeroById(list[nextIndex].id,step);
  return true;
}
function syncHeroWings(isPortrait){
  const prevBtn=$('hero-wing-prev'),nextBtn=$('hero-wing-next');
  if(!prevBtn||!nextBtn)return;
  const list=state.heroCandidates||[];
  if(!isPortrait||!isStageModeActive()||list.length<=1){
    prevBtn.hidden=true;nextBtn.hidden=true;
    return;
  }
  const activeIdx=Math.max(0,list.findIndex(item=>item.id===state.heroVideo?.id));
  const prevItem=list[(activeIdx-1+list.length)%list.length];
  const nextItem=list[(activeIdx+1)%list.length];
  const applyWing=(btn,imgId,titleId,item,dirLabel)=>{
    btn.hidden=false;
    btn.setAttribute?.('aria-label',`${dirLabel}：${item.title||''}`);
    const titleEl=$(titleId);
    if(titleEl)titleEl.textContent=item.title||'';
    const imgEl=$(imgId);
    if(imgEl){
      if(item.coverType&&item.state==='ready'){
        imgEl.src=`/covers/${item.id}?v=${item.coverVersion}`;
        imgEl.hidden=false;
      }else{
        imgEl.removeAttribute?.('src');
        imgEl.hidden=true;
      }
    }
  };
  applyWing(prevBtn,'hero-wing-prev-img','hero-wing-prev-title',prevItem,'上一条');
  applyWing(nextBtn,'hero-wing-next-img','hero-wing-next-title',nextItem,'下一条');
}
async function openHeroPlayer(){
  if(!state.heroVideo)return;
  stopHeroPreview();
  const queue=(state.heroCandidates||[]).map(item=>item.id);
  await player.open(state.heroVideo.id,{immersive:true,queue});
}
function desiredHeroPreviewMode(){return isFavoritesHero()?'quad':isRecentHero()?'resume':'highlights';}
function heroNeedsPreviewStart(){
  const v=state.heroVideo;
  return Boolean(isStageModeActive()&&v&&v.state==='ready'&&!v.missing&&(heroPreviewVideoId!==v.id||heroPreviewMode!==desiredHeroPreviewMode()));
}
function stopHeroPreview(){
  globalThis.clearTimeout?.(heroPreviewTimer);heroPreviewTimer=null;
  heroPreviewTicket++;heroPreviewVideoId=null;heroPreviewMode=null;
  $('continue-hero')?.classList?.remove?.('is-previewing');
  const video=$('hero-preview-video');
  if(video){
    video.classList?.remove?.('is-clip-fading');
    video.onloadedmetadata=video.onseeked=video.ontimeupdate=video.onended=video.onerror=null;
    video.pause?.();
    video.removeAttribute?.('src');
    video.load?.();
    video.hidden=true;
  }
  for(const tile of heroQuadVideos){
    tile.onloadedmetadata=tile.onseeked=tile.ontimeupdate=tile.onended=tile.onerror=null;
    tile.pause?.();
    tile.removeAttribute?.('src');
    tile.load?.();
    tile.remove?.();
  }
  heroQuadVideos=[];
  const quad=$('hero-preview-quad');
  if(quad){
    if(typeof quad.replaceChildren==='function')quad.replaceChildren();
    else quad.innerHTML='';
    quad.hidden=true;
  }
}
function scheduleHeroAutoplay(delay=180){
  globalThis.clearTimeout?.(heroPreviewTimer);heroPreviewTimer=null;
  if(!isStageModeActive()||document.querySelector?.('dialog[open]')||document.hidden)return;
  const v=state.heroVideo;
  if(!v||v.state!=='ready'||v.missing)return;
  heroPreviewTimer=globalThis.setTimeout?.(()=>startHeroPreview(),delay)??null;
}
function startHeroQuadPreview(hero,v){
  const quad=$('hero-preview-quad');
  if(!quad||isHeroCollapsed()||!shouldShowContinueHero())return;
  if(v.state!=='ready'||v.missing||state.selecting||document.querySelector?.('dialog[open]')||document.hidden)return;
  stopPreview();
  stopHeroPreview();
  const ticket=++heroPreviewTicket;
  heroPreviewVideoId=v.id;
  heroPreviewMode='quad';
  const active=()=>ticket===heroPreviewTicket&&state.heroVideo?.id===v.id&&!isHeroCollapsed()&&heroPreviewMode==='quad';
  quad.hidden=false;
  let failures=0;
  const fail=()=>{if(!active())return;failures++;if(failures>=4)stopHeroPreview();};
  const videos=[];
  for(let i=0;i<4;i++){
    const tile=document.createElement('video');
    videos.push(tile);
    tile.muted=true;tile.defaultMuted=true;tile.playsInline=true;tile.autoplay=true;tile.preload='auto';
    tile.setAttribute?.('muted','');tile.setAttribute?.('playsinline','');tile.setAttribute?.('webkit-playsinline','');tile.setAttribute?.('autoplay','');tile.setAttribute?.('aria-hidden','true');
    let start=0,end=HERO_QUAD_SECONDS;
    const play=()=>{
      if(!active())return;
      const attempt=tile.play?.();
      if(attempt?.then){
        attempt.then(()=>{if(!active())tile.pause?.();else hero.classList?.add?.('is-previewing');}).catch(fail);
      }else{
        hero.classList?.add?.('is-previewing');
      }
    };
    tile.onloadedmetadata=()=>{
      if(!active())return;
      const dur=Number(tile.duration);
      if(!Number.isFinite(dur)||dur<=0){fail();return;}
      const length=Math.min(HERO_QUAD_SECONDS,dur);
      start=dur>HERO_QUAD_SECONDS?(dur-HERO_QUAD_SECONDS)*i/3:0;
      end=start+length;
      if(start>0)tile.currentTime=start;else play();
    };
    tile.onseeked=play;
    tile.ontimeupdate=()=>{if(active()&&tile.currentTime>=end)tile.currentTime=start;};
    tile.onended=()=>{if(active()){tile.currentTime=start;if(start===0)play();}};
    tile.onerror=fail;
    quad.append(tile);
  }
  heroQuadVideos=videos;
  const src=`/media/${encodeURIComponent(v.id)}`;
  for(const tile of videos)tile.src=src;
}
function buildHeroHighlightClips(dur){
  if(!Number.isFinite(dur)||dur<4)return [{start:0,end:Number.isFinite(dur)&&dur>0?dur:20}];
  const maxEnd=Math.max(0.5,dur-Math.min(1.5,Math.max(0.25,dur*0.03)));
  let ratios,clipLen,minStart;
  if(dur>=24){
    ratios=[0.18,0.42,0.66,0.84];
    clipLen=Math.max(4,Math.min(5.5,dur*0.055));
    minStart=1.5;
  }else if(dur>=10){
    ratios=[0.2,0.5,0.78];
    clipLen=Math.max(2.6,Math.min(4.5,dur*0.24));
    minStart=1.2;
  }else if(dur>=6.5){
    ratios=[0.22,0.58];
    clipLen=Math.min(3,dur*0.3);
    minStart=1.2;
  }else{
    ratios=[0.28];
    clipLen=Math.min(3.5,maxEnd-1.2);
    minStart=1.2;
  }
  const clips=[];
  let prevEnd=minStart;
  for(const r of ratios){
    const start=Number(Math.max(prevEnd,dur*r).toFixed(2));
    const end=Number(Math.min(maxEnd,start+clipLen).toFixed(2));
    if(end-start>=1){
      clips.push({start,end});
      prevEnd=end;
    }
  }
  return clips.length?clips:[{start:Number(Math.min(minStart,maxEnd-1).toFixed(2)),end:Number(maxEnd.toFixed(2))}];
}
function startHeroPreview(){
  const hero=$('continue-hero'),v=state.heroVideo;
  if(!hero||!v||isHeroCollapsed()||!shouldShowContinueHero())return;
  if(v.state!=='ready'||v.missing||state.selecting||document.querySelector?.('dialog[open]')||document.hidden)return;
  if(isFavoritesHero()){startHeroQuadPreview(hero,v);return;}
  const video=$('hero-preview-video');
  if(!video)return;
  stopPreview();
  stopHeroPreview();
  const isHighlights=!isRecentHero();
  const mode=isHighlights?'highlights':'resume';
  const ticket=++heroPreviewTicket;
  heroPreviewVideoId=v.id;
  heroPreviewMode=mode;
  const active=()=>ticket===heroPreviewTicket&&state.heroVideo?.id===v.id&&!isHeroCollapsed()&&heroPreviewMode===mode;
  video.muted=true;video.defaultMuted=true;video.playsInline=true;video.autoplay=true;video.preload='auto';
  video.setAttribute?.('muted','');video.setAttribute?.('playsinline','');video.setAttribute?.('autoplay','');
  video.hidden=false;
  let clips=[{start:0,end:20}],clipIndex=0,seekingClip=false;
  const updatePreviewBadge=()=>{
    if(!isHighlights)return;
    const badge=$('hero-preview-text');
    if(badge)badge.textContent=clips.length>1?`精彩片段 ${clipIndex+1} / ${clips.length}`:'精彩片段预览中';
  };
  const play=()=>{
    if(!active())return;
    seekingClip=false;
    video.classList?.remove?.('is-clip-fading');
    const attempt=video.play?.();
    if(attempt?.then){
      attempt.then(()=>{if(!active())video.pause?.();else hero.classList?.add?.('is-previewing');}).catch(()=>{if(active())stopHeroPreview();});
    }else{
      hero.classList?.add?.('is-previewing');
    }
  };
  const seekToClip=(nextIndex,fade)=>{
    clipIndex=nextIndex%clips.length;
    updatePreviewBadge();
    const target=clips[clipIndex];
    if(fade&&canAnimateHero())video.classList?.add?.('is-clip-fading');
    else video.classList?.remove?.('is-clip-fading');
    if(target.start>0){
      seekingClip=true;
      video.currentTime=target.start;
    }else{
      seekingClip=false;
      if(fade)video.currentTime=0;
      play();
    }
  };
  video.onloadedmetadata=()=>{
    if(!active())return;
    const dur=Number(video.duration);
    if(!Number.isFinite(dur)||dur<=0){stopHeroPreview();return;}
    if(isHighlights){
      clips=buildHeroHighlightClips(dur);
      seekToClip(0,false);
    }else{
      const progressSec=isRecentHero()?Number(v.progress)||0:0;
      const start=progressSec>1&&progressSec<dur-2?progressSec:0;
      clips=[{start,end:Math.min(dur,start+20)}];
      clipIndex=0;
      if(start>0)video.currentTime=start;else play();
    }
  };
  video.onseeked=play;
  video.ontimeupdate=()=>{
    if(!active()||seekingClip)return;
    const cur=clips[clipIndex];
    if(!cur||video.currentTime<cur.end)return;
    if(isHighlights)seekToClip(clips.length>1?clipIndex+1:0,true);
    else video.currentTime=cur.start;
  };
  video.onended=()=>{
    if(!active())return;
    if(isHighlights){
      seekToClip(clips.length>1?clipIndex+1:0,true);
    }else{
      const cur=clips[0];
      video.currentTime=cur.start;
      if(cur.start===0)play();
    }
  };
  video.onerror=()=>{if(active())stopHeroPreview();};
  video.src=`/media/${encodeURIComponent(v.id)}`;
}
function heroOrientText(isPortrait){
  return isFavoritesHero()?(isPortrait?'竖屏 · 2×2 四格自动预览':'横屏 · 2×2 四格自动预览'):(isPortrait?'竖屏 · 无边流光 · 自动预览':'横屏 · 全幅宽银幕 · 自动预览');
}
function shouldShowContinueHero(){
  return isHeroView(state.view)&&!state.group&&!state.q&&!state.tag&&!state.orientation&&state.page===1;
}
function renderContinueHero(){
  const hero=$('continue-hero'),collapsed=$('continue-hero-collapsed');
  if(!hero||!collapsed)return;
  const v=state.heroVideo,isFav=isFavoritesHero(),isRecent=isRecentHero(),wantMode=desiredHeroPreviewMode();
  const stageMode=isStageModeActive();
  document.body?.classList?.toggle?.('is-stage-mode',stageMode);
  const canToggleStage=Boolean(shouldShowContinueHero()&&v&&!state.selecting);
  const navCopy={
    all:['全部巨幕','全部影片','查看全部视频'],
    favorites:['收藏巨幕','我的收藏','查看我的收藏'],
    recent:['最近观看巨幕','最近观看','查看最近观看']
  };
  document.querySelectorAll?.('[data-view]')?.forEach?.(b=>{
    const vName=b.dataset?.view;
    if(!isHeroView(vName))return;
    const isCurrent=!state.group&&state.view===vName;
    b.classList.toggle('active',isCurrent);
    const [stageName,listName,defaultTitle]=navCopy[vName];
    b.title=isCurrent&&stageMode?`再次点击收起巨幕，查看${listName}`:isCurrent&&canToggleStage?`再次点击展开${stageName}`:defaultTitle;
  });
  hero.classList?.toggle?.('is-quad-preview',isFav);
  hero.setAttribute?.('aria-label',isFav?'我的收藏巨幕':isRecent?'最近观看巨幕':'全部视频巨幕');
  if(!shouldShowContinueHero()||!v||isHeroCollapsed()||heroPreviewVideoId!==v.id||heroPreviewMode!==wantMode)stopHeroPreview();
  if(!shouldShowContinueHero()||!v){
    hero.hidden=true;collapsed.hidden=true;
    syncHeroWings(false);
    if(wasStageMode)scheduleRelayout();
    wasStageMode=false;
    return;
  }
  hero.hidden=!stageMode;
  collapsed.hidden=stageMode||!isHeroCollapsed();
  const totalSec=Number(v.duration)||0,progressSec=Number(v.progress)||0;
  const hasProgress=progressSec>1&&totalSec>0;
  const isAll=!isFav&&!isRecent;
  const showResume=!isAll&&hasProgress;
  const pct=showResume?Math.min(100,progressSec/totalSec*100):0;
  const ratio=videoRatio(v);
  const isPortrait=ratio<0.95;
  hero.classList?.toggle?.('is-portrait',isPortrait);
  $('hero-media-frame')?.style?.setProperty?.('--hero-ratio',String(Math.max(0.45,Math.min(0.95,ratio))));
  const bgImg=$('hero-bg-img'),ambientImg=$('hero-ambient-img');
  if(v.coverType&&v.state==='ready'){
    const src=`/covers/${v.id}?v=${v.coverVersion}`;
    if(bgImg){bgImg.src=src;bgImg.hidden=false;}
    if(ambientImg){ambientImg.src=src;ambientImg.hidden=false;}
  }else{
    if(bgImg){bgImg.removeAttribute?.('src');bgImg.hidden=true;}
    if(ambientImg){ambientImg.removeAttribute?.('src');ambientImg.hidden=true;}
  }
  const timeText=showResume?` · ${duration(progressSec)} / ${duration(totalSec)}`:totalSec>0?` · ${duration(totalSec)}`:'';
  const eyebrowBase=isFav
    ?(showResume?'继续观看 · 收藏':state.heroSource==='recent'?'上次观看 · 收藏':'我的收藏')
    :isRecent?(showResume?'继续观看':'上次观看')
    :'全部视频';
  if($('hero-eyebrow'))$('hero-eyebrow').textContent=eyebrowBase+timeText;
  if($('hero-orient-pill'))$('hero-orient-pill').textContent=heroOrientText(isPortrait);
  if($('hero-preview-text')){
    if(isFav)$('hero-preview-text').textContent='2×2 四格静音预览中';
    else if(isAll){
      if(!(heroPreviewVideoId===v.id&&heroPreviewMode==='highlights'&&hero.classList?.contains?.('is-previewing'))){
        $('hero-preview-text').textContent='精彩片段预览中';
      }
    }else{
      $('hero-preview-text').textContent=showResume?`静音预览中 · ${duration(progressSec)}`:'静音预览中';
    }
  }
  if($('hero-title'))$('hero-title').textContent=v.title||'';
  if($('hero-meta')){
    const groupName=state.groups.find(g=>g.id===v.groupId)?.name||'未分组';
    const tagParts=Array.isArray(v.tags)?v.tags.filter(Boolean).slice(0,3).map(t=>`#${t}`):[];
    $('hero-meta').textContent=[groupName,bytes(v.size),...tagParts].join(' · ');
  }
  if($('hero-progress-wrap'))$('hero-progress-wrap').hidden=!showResume;
  if($('hero-progress-fill'))$('hero-progress-fill').style.width=`${pct}%`;
  const playLabel=showResume?'继续播放':'立即播放';
  if($('hero-play-label'))$('hero-play-label').textContent=playLabel;
  if($('hero-collapsed-play'))$('hero-collapsed-play').textContent=playLabel;
  if($('hero-collapse-label'))$('hero-collapse-label').textContent=isFav?'收起头区 · 查看全部收藏':isRecent?'收起头区 · 查看最近观看':'收起头区 · 查看全部影片';
  const countTotal=isFav?(state.favoritesTotal||state.items.length):isRecent?(state.recentTotal||state.items.length):(state.libraryTotal||state.items.length);
  if($('hero-total-count'))$('hero-total-count').textContent=`(${countTotal})`;
  if($('hero-favorite'))$('hero-favorite').classList?.toggle?.('is-favorite',Boolean(v.favorite));
  if($('hero-favorite-label'))$('hero-favorite-label').textContent=v.favorite?'已收藏':'收藏';
  if($('hero-collapsed-info')){
    const prefix=isFav?(state.heroSource==='recent'?'上次观看 · 收藏':'我的收藏'):isRecent?(showResume?'继续观看':'上次观看'):'全部视频';
    $('hero-collapsed-info').textContent=`${prefix}：${v.title||''}${showResume?`（${duration(progressSec)} / ${duration(totalSec)}）`:''}`;
  }
  if($('hero-expand'))$('hero-expand').textContent=isFav?'展开收藏巨幕 ↓':isRecent?'展开续播头区 ↓':'展开全部巨幕 ↓';
  const recentWrap=$('hero-recent-wrap'),recentStrip=$('hero-recent-strip'),recentLabel=$('hero-recent-label');
  if(recentWrap&&recentStrip){
    const allPicks=state.heroCandidates||[];
    const activeIdx=Math.max(0,allPicks.findIndex(item=>item.id===v.id));
    const maxVisible=5;
    const start=allPicks.length<=maxVisible?0:Math.max(0,Math.min(activeIdx-1,allPicks.length-maxVisible));
    const picks=allPicks.slice(start,start+maxVisible);
    recentWrap.hidden=allPicks.length<=1;
    const fallbackScope=isFav?'我的收藏':isRecent?'最近观看':'全部视频';
    if(recentLabel)recentLabel.textContent=allPicks.length>1?`滚轮 / 点按切换 · ${activeIdx+1} / ${allPicks.length}`:`${fallbackScope} · 滚轮 / 点按切换`;
    recentStrip.innerHTML=picks.map(item=>{
      const active=item.id===v.id;
      const portrait=videoRatio(item)<0.95;
      const sub=!isAll&&item.duration>0&&item.progress>1?`${portrait?'竖屏':'横屏'} · ${Math.round(Math.min(100,item.progress/item.duration*100))}%`:(portrait?'竖屏':'横屏');
      const thumb=item.coverType&&item.state==='ready'?`<img src="/covers/${item.id}?v=${item.coverVersion}" alt="" loading="lazy">`:icon('film');
      return `<button type="button" class="hero-pick-btn${active?' active':''}" data-hero-pick="${item.id}"><span class="hero-pick-thumb${portrait?' is-portrait':''}">${thumb}</span><span class="hero-pick-text"><strong>${escapeHtml(item.title)}</strong><small>${sub}</small></span></button>`;
    }).join('');
  }
  if(wasStageMode&&!stageMode)scheduleRelayout();
  wasStageMode=stageMode;
  syncHeroWings(isPortrait);
  syncMobileUi();
  if(heroNeedsPreviewStart())scheduleHeroAutoplay();
  scheduleVideoPrefetch();
}
let editRequest=0,editSaving=false;
const coverPicker=setupCoverPicker({dialog:$('edit-dialog'),input:$('edit-cover'),video:$('cover-frame-video'),panel:$('cover-frame-panel'),choose:$('cover-frame-open'),capture:$('cover-frame-use'),preview:$('cover-frame-preview'),status:$('cover-frame-status'),timeline:$('cover-frame-time'),timeLabel:$('cover-frame-time-label'),onBusy:busy=>{$('edit-form').querySelector('[type="submit"]').disabled=busy||editSaving;}});
$('edit-dialog').addEventListener('close',()=>{editRequest++;editSaving=false;state.editing=null;});
// 单个视频的标签数量上限，与存储层 tagsOf() 的校验保持一致
const MAX_TAGS=50;
// 横竖屏都沿用真实宽高比，竖屏不能取倒数变成横向封面。
function videoRatio(v){
  const w=Number(v?.width),h=Number(v?.height);
  // 非有限或非正数一律退回 16/9，避免把 Infinity/NaN 写进 data-ratio
  if(!Number.isFinite(w)||!Number.isFinite(h)||w<=0||h<=0)return 16/9;
  return w/h;
}
const renderPagination=createPaginationRenderer();
let requestNumber=0;
fillIcons();
const report=e=>toast(e.message,true);
const action=fn=>async(...args)=>{try{await fn(...args);}catch(e){report(e);}};
function options(){return '<option value="">未分组</option>'+state.groups.map(g=>`<option value="${g.id}">${escapeHtml(g.name)}</option>`).join('');}
function title(){if(state.group==='ungrouped')return '未分组';if(state.group)return state.groups.find(g=>g.id===state.group)?.name||'分组';return {all:'全部视频',favorites:'我的收藏',recent:'最近观看'}[state.view];}
const VALID_VIEWS=new Set(['all','favorites','recent']),VALID_SORTS=new Set(['newest','oldest','title','duration','size']),VALID_ORIENTATIONS=new Set(['','portrait','landscape']);
function readUrlState(){
  const search=window.location?.search;
  if(typeof search!=='string')return;
  const params=new URLSearchParams(search);
  const view=params.get('view')||'all';
  const sort=params.get('sort')||'newest';
  const orientation=params.get('orientation')||'';
  const page=Math.floor(Number(params.get('page'))||1);
  state.view=VALID_VIEWS.has(view)?view:'all';
  state.group=params.get('group')||'';
  if(state.group)state.view='all';
  state.q=(params.get('q')||'').trim().slice(0,200);
  state.tag=(params.get('tag')||'').trim().slice(0,MAX_TAG_LENGTH);
  state.orientation=VALID_ORIENTATIONS.has(orientation)?orientation:'';
  state.sort=VALID_SORTS.has(sort)?sort:'newest';
  state.page=page>=1?page:1;
  if($('search'))$('search').value=state.q;
  if($('sort'))$('sort').value=state.sort;
  if(typeof syncSearchClear==='function')syncSearchClear();
}
function syncUrlState({push=false}={}){
  if(!window.history?.replaceState||!window.location)return;
  const params=new URLSearchParams();
  if(state.group)params.set('group',state.group);
  else if(state.view!=='all')params.set('view',state.view);
  if(state.q)params.set('q',state.q);
  if(state.tag)params.set('tag',state.tag);
  if(state.orientation)params.set('orientation',state.orientation);
  if(state.sort!=='newest')params.set('sort',state.sort);
  if(state.page>1)params.set('page',String(state.page));
  const qs=params.toString();
  const basePath=window.location.pathname||'/';
  const next=basePath+(qs?`?${qs}`:'');
  const current=basePath+(window.location.search||'');
  if(next===current)return;
  if(push&&window.history.pushState)window.history.pushState(null,'',next);
  else window.history.replaceState(null,'',next);
}
function renderFilterBar(){
  const orientationWrap=$('orientation-filter');
  if(orientationWrap){
    for(const btn of orientationWrap.querySelectorAll('[data-orientation]')){
      btn.setAttribute('aria-pressed',String((btn.dataset.orientation||'')===state.orientation));
    }
  }
  const list=$('tag-filter-list'),more=$('tag-filter-more'),reset=$('filter-reset');
  if(list){
    const allTags=Array.isArray(state.tags)?state.tags:[];
    const limit=state.tagsExpanded?30:10;
    const shown=allTags.slice(0,limit);
    if(state.tag&&!shown.some(entry=>entry.tag.toLowerCase()===state.tag.toLowerCase())){
      const matched=allTags.find(entry=>entry.tag.toLowerCase()===state.tag.toLowerCase())||{tag:state.tag,count:0};
      shown.unshift(matched);
    }
    list.innerHTML=shown.map(entry=>{
      const active=Boolean(state.tag)&&entry.tag.toLowerCase()===state.tag.toLowerCase();
      return `<button type="button" class="tag-filter-btn" data-filter-tag="${escapeHtml(entry.tag)}" aria-pressed="${active}" title="按标签筛选：${escapeHtml(entry.tag)}"><span class="tag-filter-pill">#${escapeHtml(entry.tag)}${entry.count?` <small>${entry.count}</small>`:''}</span></button>`;
    }).join('');
    if($('tag-filter-empty'))$('tag-filter-empty').hidden=allTags.length>0;
    if(more){
      more.hidden=allTags.length<=10;
      more.textContent=state.tagsExpanded?'收起标签':`展开标签 (${allTags.length})`;
      more.setAttribute('aria-expanded',String(state.tagsExpanded));
    }
  }
  if($('filter-trigger'))$('filter-trigger').classList?.toggle?.('active',Boolean(state.tag));
  if($('filter-active-badge')){
    $('filter-active-badge').textContent=state.tag?`#${state.tag}`:'';
    $('filter-active-badge').hidden=!state.tag;
  }
  if(reset)reset.hidden=!(state.orientation||state.tag||state.q);
  syncMobileUi();
}
async function refresh({syncUrl=true,pushUrl=false}={}){
  renderReelScopeOptions();
  const number=++requestNumber;
  const wantHero=shouldShowContinueHero(),isFavHero=isFavoritesHero(),isRecHero=isRecentHero(),isAllHero=wantHero&&!isFavHero&&!isRecHero;
  const heroOrient=isAllHero?preferredAllHeroOrientation():'';
  if(heroOrient)lastAllHeroOrientation=heroOrient;
  const params=new URLSearchParams({view:state.view,group:state.group,q:state.q,tag:state.tag,orientation:state.orientation,sort:state.sort,page:state.page});
  const [library,result,heroExtraResult]=await Promise.all([
    api('/api/library'),
    api(`/api/videos?${params}`),
    wantHero&&isFavHero
      ?api('/api/videos?view=recent&limit=24').catch(()=>({items:[]}))
      :isAllHero
        ?api(`/api/videos?view=all&orientation=${heroOrient}&sort=random&limit=48`).catch(()=>({items:[]}))
        :Promise.resolve(null)
  ]);
  if(number!==requestNumber)return;
  if(result.total&&state.page>result.pages){state.page=result.pages;return refresh({syncUrl,pushUrl:false});}
  state.groups=library.groups;state.items=result.items;state.pages=Math.max(1,result.pages);state.tags=library.tags||[];
  state.libraryTotal=Number(library?.stats?.total)||(!isFavHero&&!isRecHero?Number(result?.total)||0:state.libraryTotal);
  state.favoritesTotal=Number(library?.stats?.favorites)||(isFavHero?Number(result?.total)||0:0);
  if(isRecHero)state.recentTotal=Number(result?.total)||0;
  stopPreview();
  const prevHero=state.heroVideo;
  recentHeroIds.clear();
  if(wantHero){
    const ready=list=>(Array.isArray(list)?list:[]).filter(v=>v&&v.state==='ready'&&!v.missing);
    let candidates=[];
    if(isFavHero){
      const recentList=ready(heroExtraResult?.items).filter(v=>v.favorite).slice(0,5);
      for(const item of recentList)recentHeroIds.add(item.id);
      const seen=new Set();
      for(const item of [...recentList,...ready(result.items).filter(v=>v.favorite)]){
        if(seen.has(item.id))continue;
        seen.add(item.id);candidates.push(item);
        if(candidates.length>=24)break;
      }
    }else if(isRecHero){
      candidates=ready(result.items).slice(0,24);
      for(const item of candidates)recentHeroIds.add(item.id);
    }else{
      const seen=new Set(),pool=[];
      for(const item of [...ready(heroExtraResult?.items),...ready(result.items)]){
        if(seen.has(item.id))continue;
        seen.add(item.id);pool.push(item);
      }
      const oriented=pool.filter(v=>matchesHeroOrientation(v,heroOrient));
      const sourceList=oriented.length?oriented:ready(result.items);
      const nonRecent=sourceList.filter(v=>!v.lastViewedAt);
      if(nonRecent.length){
        candidates=orderFreshAllHero(nonRecent).slice(0,24);
      }else{
        const byViewed=sourceList.toSorted((a,b)=>(Number(a.lastViewedAt)||0)-(Number(b.lastViewedAt)||0));
        candidates=(byViewed.length>1?[...orderFreshAllHero(byViewed.slice(0,-1)),byViewed.at(-1)]:byViewed).slice(0,24);
      }
      const keepId=state.heroSelectedByView.all;
      if(keepId&&!candidates.some(v=>v.id===keepId)){
        const kept=pool.find(v=>v.id===keepId)||(prevHero?.id===keepId&&prevHero.state==='ready'&&!prevHero.missing&&matchesHeroOrientation(prevHero,heroOrient)?prevHero:null);
        if(kept)candidates=[kept,...candidates.slice(0,23)];
      }
    }
    state.heroCandidates=candidates;
    const savedId=state.heroSelectedByView[heroViewKey()];
    state.heroVideo=candidates.find(v=>v.id===savedId)||candidates[0]||null;
    state.heroSelectedByView[heroViewKey()]=state.heroVideo?.id||null;
    if(isAllHero&&state.heroVideo&&(!savedId||state.heroVideo.id!==savedId)){
      recordAllHeroShown(state.heroVideo.id,candidates);
    }
    state.heroSource=isRecHero?'recent':isFavHero?(state.heroVideo&&recentHeroIds.has(state.heroVideo.id)?'recent':'latest'):'all';
  }else{
    state.heroCandidates=[];state.heroVideo=null;
  }
  renderReelScopeOptions();
  const pendingDelete=state.items.some(v=>v.state==='deleting');
  $('library-alert').classList.toggle('hidden',!pendingDelete&&!library.warnings?.length);
  const classificationWarnings=library.warnings?.some(w=>w.kind==='classification');
  $('library-alert').textContent=pendingDelete?'有视频尚未完成删除。请关闭占用文件的程序，再从该视频的“更多操作”中重试删除。':classificationWarnings?'启动时有恢复或自动分类提示。完整上传的文件仍已保存，请检查分类规则和被占用的文件。':library.warnings?.length?'启动时有本地文件未能完成恢复或清理，请检查文件是否被其他程序占用，停止后重新启动重试。':'';
  for(const id of state.selected)if(!state.items.some(v=>v.id===id))state.selected.delete(id);
  $('all-count').textContent=library.stats.total;$('favorite-count').textContent=library.stats.favorites;
  lastLibraryStats=library.stats;
  syncCompressionUi(library.compression,{fromPoll:false});
  $('group-nav').innerHTML=`<button class="nav-item${state.group==='ungrouped'?' active':''}" data-group="ungrouped">${icon('folder')}未分组<span class="nav-count">${library.stats.ungrouped}</span></button>`+state.groups.map(g=>`<button class="nav-item${state.group===g.id?' active':''}" data-group="${g.id}">${icon('folder')}<span class="group-label">${escapeHtml(g.name)}</span><span class="nav-count">${g.count}</span></button>`).join('');
  document.querySelectorAll('[data-view]').forEach(b=>b.classList.toggle('active',!state.group&&state.view===b.dataset.view));
  if($('groups-all-reset'))$('groups-all-reset').classList?.toggle?.('active',!state.group&&state.view==='all');
  if($('groups-trigger'))$('groups-trigger').classList?.toggle?.('active',Boolean(state.group));
  if($('groups-trigger-label')){
    $('groups-trigger-label').textContent=state.group==='ungrouped'?'未分组':state.group?(state.groups.find(g=>g.id===state.group)?.name||'分组'):'分组';
  }
  const orientationText=state.orientation==='portrait'?'竖屏':state.orientation==='landscape'?'横屏':'';
  const resultNotes=[state.q?'搜索结果':'',orientationText,state.tag?`#${state.tag}`:''].filter(Boolean);
  $('page-title').textContent=title();$('result-info').textContent=`${result.total} 个视频${resultNotes.length?' · '+resultNotes.join(' · '):''}`;
  $('footer-count').textContent=`${library.stats.total} 个视频 / ${bytes(library.stats.bytes)}`;
  $('group-settings').classList.toggle('hidden',!state.group||state.group==='ungrouped');
  for(const id of ['upload-group','edit-group','move-group']){
    const value=$(id).value;$(id).innerHTML=options();$(id).value=state.groups.some(g=>g.id===value)?value:'';
  }
  $('video-grid').innerHTML=result.items.map((v,index)=>{
    const ratio=videoRatio(v);
    const group=state.groups.find(g=>g.id===v.groupId)?.name||'未分组';
    const previewable=v.state==='ready'&&!v.missing;
    const tagList=Array.isArray(v.tags)?v.tags.filter(Boolean):[];
    const tagsMarkup=tagList.length?`<div class="card-tags">${tagList.slice(0,3).map(t=>`<button type="button" class="card-tag" data-tag="${escapeHtml(t)}" aria-pressed="${Boolean(state.tag)&&t.toLowerCase()===state.tag.toLowerCase()}" title="按标签筛选：${escapeHtml(t)}"><span class="card-tag-pill">#${escapeHtml(t)}</span></button>`).join('')}${tagList.length>3?`<span class="card-tag-more">+${tagList.length-3}</span>`:''}</div>`:'';
    return `<article class="video-card${state.selected.has(v.id)?' selected':''}" data-id="${v.id}" data-layout-order="${index}" data-ratio="${ratio}" data-orient="${ratio<1.05?'portrait':'landscape'}" style="--card-i:${Math.min(index,7)}"><div class="thumbnail" data-play="${v.id}" data-previewable="${previewable}" role="button" tabindex="0" aria-label="播放 ${escapeHtml(v.title)}">${v.coverType&&v.state==='ready'?`<img src="/covers/${v.id}?v=${v.coverVersion}" alt="${escapeHtml(v.title)} 的封面" loading="lazy" decoding="async">`:`<div class="placeholder-cover">${icon('film')}</div>`}<span class="card-play">${icon('play')}</span>${previewable?`<button class="card-preview" type="button" aria-pressed="false" aria-label="预览 ${escapeHtml(v.title)}" title="预览（2×2 静音）">${icon('grid')}</button>`:''}<span class="duration-badge">${v.state==='deleting'?'删除未完成':v.missing?'文件缺失':duration(v.duration)}</span><div class="card-progress"></div></div>${state.selecting?`<input class="select-checkbox" type="checkbox" data-select="${v.id}" aria-label="选择 ${escapeHtml(v.title)}" ${state.selected.has(v.id)?'checked':''}>`:''}<div class="card-info"><div class="card-info-text"><button class="card-title" data-play="${v.id}" title="${escapeHtml(v.title)}">${escapeHtml(v.title)}</button><div class="card-meta"><span class="card-group-badge" title="${escapeHtml(group)}">${escapeHtml(group)}</span><span class="card-size">${bytes(v.size)}</span></div>${tagsMarkup}</div><div class="card-actions"><button class="icon-button${v.favorite?' is-favorite':''}" data-favorite="${v.id}" aria-label="${v.favorite?'取消收藏':'收藏'} ${escapeHtml(v.title)}">${icon('heart')}</button><button class="icon-button" data-menu="${v.id}" aria-label="更多操作 ${escapeHtml(v.title)}">${icon('more')}</button></div></div></article>`;
  }).join('');
  relayout();
  for(const v of state.items){
    const thumb=$('video-grid').querySelector(`[data-id="${v.id}"] .thumbnail`);
    if(thumb&&!thumb.style.aspectRatio)thumb.style.aspectRatio=String(videoRatio(v));
    const bar=$('video-grid').querySelector(`[data-id="${v.id}"] .card-progress`);
    if(bar)bar.style.width=`${v.duration>0?Math.min(100,v.progress/v.duration*100):0}%`;}
  const hasFilter=Boolean(state.q||state.tag||state.orientation);
  $('empty-state').classList.toggle('hidden',result.total!==0);
  const isInitial=library.stats.total===0&&!hasFilter&&!state.group&&state.view==='all';
  $('empty-title').textContent=isInitial?'让你的影片库从这里开始':hasFilter?'没有找到匹配的视频':state.view==='favorites'?'收藏想再看一次的视频':state.view==='recent'?'还没有观看记录':'这个分组还没有视频';
  $('empty-description').textContent=isInitial?'拖入视频，或点击上传。所有文件都保存在这台电脑上。':hasFilter?'试试调整关键词、方向或标签筛选条件。':state.view==='favorites'?'点击视频旁的爱心，即可加入收藏。':state.view==='recent'?'打开一个视频，观看记录就会显示在这里。':'可以上传新视频，或通过批量管理把视频移到这里。';
  $('empty-upload').classList.toggle('hidden',state.view!=='all'||hasFilter);$('empty-upload').innerHTML=icon('upload')+(isInitial?'上传视频，可批量选择':'批量上传视频');
  $('empty-state').querySelector('.format-note').classList.toggle('hidden',state.view!=='all'||hasFilter);
  $('pagination').innerHTML=result.pages>1?renderPagination({page:state.page,pages:result.pages}):'';
  if($('edit-dialog').open)renderTagPicker();
  renderContinueHero();
  renderFilterBar();
  renderSelection();
  if(syncUrl)syncUrlState({push:pushUrl});
}
// 点选页码和“跳转”输入框都会改写当前页，统一走这里，保证清空选择并回到顶部。
async function goToPage(value,{pushUrl=true}={}){
  const target=Math.min(state.pages,Math.max(1,Math.floor(Number(value)||1)));
  const input=$('pagination-jump-input');
  if(target===state.page){if(input)input.value=state.page;return;}
  state.page=target;state.selected.clear();
  state.lastSelectedId=null;
  await refresh({pushUrl});
  window.scrollTo?.({top:0,behavior:'smooth'});
}
function renderSelection(){
  $('selection-bar').classList.toggle('hidden',!state.selecting);$('selection-count').textContent=`已选择 ${state.selected.size} 个`;
  const empty=state.selected.size===0;
  $('move-selected').disabled=empty;$('delete-selected').disabled=empty;
  if($('favorite-selected'))$('favorite-selected').disabled=empty;
  if($('unfavorite-selected'))$('unfavorite-selected').disabled=empty;
  if($('tag-selected'))$('tag-selected').disabled=empty;
  $('select-mode').classList.toggle('hidden',state.selecting);
  $('select-all').textContent=state.items.length>0&&state.items.every(v=>state.selected.has(v.id))?'取消全选':'选择本页';
  document.querySelectorAll('.video-card').forEach(card=>card.classList.toggle('selected',state.selected.has(card.dataset.id)));
  syncMobileUi();
}
function leaveSelection(){state.selecting=false;state.selected.clear();state.lastSelectedId=null;}
// —— 编辑视频时的标签点选区 ——
// 候选项来自服务端的“已有标签”清单；自己写的标签随保存一起记录，下次打开就出现在候选里。
function tagLibrary(){return mergeTags((state.tags||[]).map(entry=>entry.tag),state.draftTags).map(tag=>state.tags.find(entry=>entry.tag.toLowerCase()===tag.toLowerCase())||{tag,count:0});}
function renderTagPicker(){
  const chips=$('edit-tag-chips'),suggestions=$('edit-tag-suggestions');
  const chosen=state.draftTags;
  chips.innerHTML=chosen.length?chosen.map((tag,index)=>`<span class="tag-chip">${escapeHtml(tag)}<button type="button" class="tag-chip-remove" data-tag-index="${index}" aria-label="移除标签 ${escapeHtml(tag)}">${icon('close')}</button></span>`).join(''):'<span class="tag-chips-empty">还没有标签，从下面点选或自己写一个</span>';
  const library=tagLibrary();
  fillTagSuggestions($('tag-suggestions'),library);
  const rest=suggestedTags(library,chosen);
  suggestions.innerHTML=rest.slice(0,40).map(entry=>`<button type="button" class="tag-suggestion" data-tag-add="${escapeHtml(entry.tag)}">＋ ${escapeHtml(tagLabel(entry))}</button>`).join('');
  suggestions.classList.toggle('hidden',rest.length===0);
  $('edit-tag-hint').textContent=`已选 ${chosen.length} 个标签 · 最多 ${MAX_TAGS} 个，每个最长 ${MAX_TAG_LENGTH} 字`
    +(library.length>1?` · 已有 ${library.length} 个可选标签`:'')
    +(rest.length>40?` · 候选较多，已在输入框支持联想`:'');
}
function tagDraftAdd(value,{feedback=true}={}){
  const typed=parseTagInput(value);
  if(!typed.length)return;
  const before=state.draftTags.length;
  const merged=mergeTags(state.draftTags,typed);
  state.draftTags=merged.slice(0,MAX_TAGS);
  renderTagPicker();
  if(!feedback)return;
  if(merged.length>MAX_TAGS)toast(`标签最多 ${MAX_TAGS} 个，多出的没有加入`,true);
  else if(before===state.draftTags.length)toast(`“${typed[0]}”已经在标签里了`);
}
// 已选标签 + 输入框里还没提交的文字一起算上；单个标签超长时返回 null，由调用方提示。
function collectTags(){
  const raw=$('edit-tags').value.trim();
  if(raw.length>MAX_TAG_LENGTH&&parseTagInput(raw).some(tag=>tag.length>=MAX_TAG_LENGTH)){toast(`单个标签最多 ${MAX_TAG_LENGTH} 个字`,true);return null;}
  return mergeTags(state.draftTags,parseTagInput(raw)).slice(0,MAX_TAGS);
}
function tagDraftRemove(index){
  if(!Number.isInteger(index)||index<0||index>=state.draftTags.length)return;
  state.draftTags=state.draftTags.filter((_,i)=>i!==index);
  renderTagPicker();
}
// 分隔符/回车提交：输入框里一定是完整标签，超过长度上限时提示而不是静默截断。
function tagDraftCommitInput(){
  const value=$('edit-tags').value;
  if(!value.trim())return;
  if(value.trim().length>MAX_TAG_LENGTH){toast(`单个标签最多 ${MAX_TAG_LENGTH} 个字，可先用逗号分成多个标签`,true);return;}
  $('edit-tags').value='';
  tagDraftAdd(value);
}
function setupTagPicker(){
  const input=$('edit-tags'),suggestions=$('edit-tag-suggestions'),chips=$('edit-tag-chips');
  input.onkeydown=e=>{if(e.key==='Enter'){if(e.isComposing||e.keyCode===229)return;e.preventDefault();tagDraftCommitInput();}};
  input.oninput=()=>{if(/[,，、;；|\n\r\t]/.test(input.value))tagDraftCommitInput();};
  // 输入框里留着未提交的文字时，直接用“加入自定义标签”或保存一并收下（超长由 collectTags 提示）
  $('edit-tag-add').onclick=()=>{if(!$('edit-tags').value.trim()){input.focus();return;}tagDraftCommitInput();input.focus();};
  chips.onclick=e=>{const button=e.target.closest('[data-tag-index]');if(button)tagDraftRemove(Number(button.dataset.tagIndex));};
  suggestions.onclick=e=>{
    const button=e.target.closest('[data-tag-add]');
    if(!button)return;
    const tag=button.dataset.tagAdd;
    // 候选是已存储的完整名称，不按自定义输入的分隔符拆开，也不弹出输入键盘。
    const before=state.draftTags.length,merged=mergeTags(state.draftTags,[tag]);
    if(merged.length>MAX_TAGS){
      $('edit-tag-hint').textContent='已达上限：最多 50 个标签，请先移除一个再选择';
      return;
    }
    state.draftTags=merged;
    renderTagPicker();
    $('edit-tag-hint').textContent=(merged.length>before?`已加入“${tag}” · `:`“${tag}”已选中 · `)+$('edit-tag-hint').textContent;
  };
}
setupTagPicker();
function showUpload(){stopPreview();stopHeroPreview();$('upload-group').value=state.group&&state.group!=='ungrouped'?state.group:'';$('upload-dialog').showModal();}
function confirm(title,description){
  const dialog=$('confirm-dialog');$('confirm-title').textContent=title;$('confirm-description').textContent=description;dialog.showModal();
  return new Promise(resolve=>{
    let answer=false;
    $('confirm-yes').onclick=()=>{answer=true;dialog.close();};
    if(typeof HTMLButtonElement==='undefined'||!('commandForElement' in HTMLButtonElement.prototype)){
      $('confirm-no').onclick=()=>dialog.close();
    }
    dialog.addEventListener('close',()=>resolve(answer),{once:true});
  });
}
async function edit(id){
  const ticket=++editRequest,v=await api(`/api/videos/${id}`);if(ticket!==editRequest)return;
  state.editing=id;editSaving=false;coverPicker.reset({id,available:!v.missing&&(!v.state||v.state==='ready')});
  // 进入编辑时把该视频已有的标签放进已选区，输入框留空用于新增
  state.draftTags=mergeTags(v.tags);
  $('edit-title').value=v.title;$('edit-tags').value='';$('edit-group').innerHTML=options();$('edit-group').value=v.groupId||'';$('edit-cover').value='';$('edit-dialog').showModal();renderTagPicker();
}
function showGroup(id=null){state.editingGroup=id;$('group-dialog-title').textContent=id?'管理分组':'创建分组';$('group-name').value=id?state.groups.find(g=>g.id===id)?.name||'':'';$('delete-group').classList.toggle('hidden',!id);$('group-dialog').showModal();}
if(typeof HTMLButtonElement==='undefined'||!('commandForElement' in HTMLButtonElement.prototype)){
  document.querySelectorAll('[data-close]').forEach(button=>button.onclick=()=>button.closest('dialog').close());
}
document.querySelectorAll('dialog').forEach(dialog=>{
  if(typeof HTMLDialogElement==='undefined'||!('closedBy' in HTMLDialogElement.prototype)){
    let outsideDown=false;
    const isOutside=e=>{
      if(e.target!==dialog)return false;
      const r=dialog.getBoundingClientRect();
      return e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom;
    };
    dialog.addEventListener('pointerdown',e=>{outsideDown=isOutside(e);});
    dialog.addEventListener('pointerup',e=>{if(outsideDown&&isOutside(e))dialog.close();outsideDown=false;});
  }
  dialog.addEventListener('close',()=>{if(heroNeedsPreviewStart())scheduleHeroAutoplay(200);});
});
$('help-button').onclick=()=>{closePopovers();$('help-dialog').showModal();};$('upload-button').onclick=()=>{closePopovers();showUpload();};$('empty-upload').onclick=showUpload;
let classificationPanel;
$('classification-button').onclick=async()=>{
  closePopovers();stopPreview();stopHeroPreview();
  try {
    if(!classificationPanel){const {setupClassification}=await import('./classification.js');classificationPanel=setupClassification({getGroups:()=>state.groups,refresh,createGroup:()=>showGroup()});}
    await classificationPanel.open();
  }catch{toast('请停止并重新启动映库，再使用自动分类。',true);}
};
let lastLibraryStats=null,compressionState=null,compressionPollTimer=null,lastCompCompleted=0;
function isCompressionRunning(comp){
  return Boolean(comp&&(comp.scanning||comp.activeId||comp.queued>0));
}
function formatCompEta(sec,endAt){
  const s=Math.max(0,Math.round(Number(sec)||0));
  const h=Math.floor(s/3600),m=Math.floor((s%3600)/60);
  const span=h>0?`${h} 小时 ${m} 分钟`:m>0?`${m} 分钟`:'不到 1 分钟';
  if(!Number.isFinite(endAt))return span;
  const d=new Date(endAt),p=n=>String(n).padStart(2,'0');
  return `${span}（预计 ${p(d.getHours())}:${p(d.getMinutes())} 完成）`;
}
function formatCompEtaShort(sec){
  const s=Math.max(0,Math.round(Number(sec)||0));
  const h=Math.floor(s/3600),m=Math.floor((s%3600)/60);
  return h>0?`${h}h${String(m).padStart(2,'0')}m`:m>0?`${m}m`:'<1m';
}
function syncCompressionUi(comp,{fromPoll=false}={}){
  const prevCompleted=lastCompCompleted;
  compressionState=comp||null;
  if(comp&&Number.isFinite(comp.completed))lastCompCompleted=comp.completed;
  const running=isCompressionRunning(comp);
  const compBtn=$('compress-button'),compLabel=$('compress-button-label'),compStatus=$('compress-status');
  if(compBtn){
    compBtn.hidden=comp?.enabled===false;
    compBtn.classList?.toggle?.('is-running',running);
  }
  const compDot=$('tools-compress-dot');
  if(compDot)compDot.hidden=!running;
  if($('tools-trigger'))$('tools-trigger').classList?.toggle?.('has-running-task',running);
  const mobileCompBtn=$('mobile-sheet-compress'),mobileCompVal=$('mobile-sheet-compress-val');
  if(mobileCompBtn){
    mobileCompBtn.hidden=comp?.enabled===false;
    mobileCompBtn.classList?.toggle?.('is-running',running);
  }
  if(mobileCompVal)mobileCompVal.textContent=comp?.scanning?'扫描中':running?'进行中':'空闲';
  if(compLabel)compLabel.textContent=running?'安全停止后台瘦身':'后台瘦身全库视频';
  if(compStatus){
    if(comp?.scanning){
      compStatus.hidden=false;
      compStatus.textContent=`正在扫描可瘦身视频 (${comp.scanDone||0}/${comp.scanTotal||0})，不影响正常观看…`;
    }else if(running){
      compStatus.hidden=false;
      const rem=(comp.activeId?1:0)+(comp.queued||0);
      const stageText=comp.activeStage==='verify'?'校验中':`${comp.activePercent||0}%`;
      const head=comp.activeTitle?`「${comp.activeTitle}」${stageText} · `:'';
      const saved=comp.savedBytes?` · 已省 ${bytes(comp.savedBytes)}`:'';
      const etaText=Number.isFinite(comp.etaSeconds)?` · 约剩 ${formatCompEta(comp.etaSeconds,comp.estimatedEndAt)}`:'';
      compStatus.textContent=`瘦身中：${head}剩余 ${rem} 个${etaText}${saved}`;
    }else if(comp?.completed>0){
      compStatus.hidden=false;
      compStatus.textContent=`本轮已后台瘦身 ${comp.completed} 个，节省 ${bytes(comp.savedBytes||0)}`;
    }else{
      compStatus.hidden=true;
      compStatus.textContent='';
    }
  }
  if(lastLibraryStats&&$('storage-info')){
    const compPending=(comp?.activeId?1:0)+(comp?.queued||0);
    $('storage-info').textContent=`${lastLibraryStats.total} 个视频 · ${bytes(lastLibraryStats.bytes)}`+(comp?.scanning?` · 扫描瘦身中`:compPending?` · 后台瘦身中 (${compPending}${Number.isFinite(comp?.etaSeconds)?`，约剩 ${formatCompEtaShort(comp.etaSeconds)}`:''})`:'');
  }
  if(fromPoll&&comp&&comp.completed>prevCompleted&&!$('player-dialog')?.open){
    refresh({syncUrl:false}).catch(()=>{});
  }
  if(compressionPollTimer){clearTimeout(compressionPollTimer);compressionPollTimer=null;}
  if(running){
    compressionPollTimer=setTimeout(()=>{
      fetch('/api/compression/status',{priority:'low'})
        .then(r=>r.ok?r.json():Promise.reject(new Error('status')))
        .then(next=>syncCompressionUi(next,{fromPoll:true}))
        .catch(()=>{});
    },3000);
  }
}
const toggleCompression=action(async()=>{
  if(isCompressionRunning(compressionState)){
    const st=await api('/api/compression/stop','POST',{});
    syncCompressionUi(st,{fromPoll:false});
    toast('已安全无损停止后台瘦身');
  }else{
    const st=await api('/api/compression/start','POST',{minBpp:0.05});
    syncCompressionUi(st,{fromPoll:false});
    toast('已启动后台在线瘦身，可正常看影片和上传');
  }
});
if($('compress-button'))$('compress-button').onclick=toggleCompression;
let triagePanel;
async function openTriage(){
  closePopovers();stopPreview();stopHeroPreview();
  try {
    if(!triagePanel){const {setupTriage}=await import('./triage.js');triagePanel=setupTriage({getGroups:()=>state.groups,getTags:()=>state.tags,getCurrentFilter:()=>({view:state.view,group:state.group,q:state.q,tag:state.tag,orientation:state.orientation,sort:state.sort}),refresh,confirmAction:confirm});}
    await triagePanel.open();
  }catch{toast('请停止并重新启动映库，再使用极速分拣。',true);}
}
if($('triage-button'))$('triage-button').onclick=openTriage;
let dedupePanel;
async function openDedupe(){
  closePopovers();stopPreview();stopHeroPreview();
  try {
    if(!dedupePanel){const {setupDedupe}=await import('./dedupe.js');dedupePanel=setupDedupe({refresh,confirmAction:confirm,openVideo:id=>{void player.open(id).catch(report);}});}
    await dedupePanel.open();
  }catch{toast('请停止并重新启动映库，再使用内容排重。',true);}
}
if($('dedupe-button'))$('dedupe-button').onclick=openDedupe;
if($('upload-triage-btn'))$('upload-triage-btn').onclick=()=>{
  $('upload-dialog')?.close?.();
  return openTriage();
};
$('new-group').onclick=()=>{closePopovers();showGroup();};$('group-settings').onclick=()=>showGroup(state.group);
async function switchPrimaryView(targetView){
  if(!targetView)return;
  closePopovers();
  closeMobileMoreSheet?.();
  if(isHeroView(targetView)&&state.view===targetView&&shouldShowContinueHero()&&state.heroVideo&&!state.selecting){
    if(isStageModeActive())collapseHeroWithMotion();
    else{
      expandHeroWithMotion();
      window.scrollTo?.({top:0,behavior:'smooth'});
    }
    return;
  }
  state.view=targetView;state.group='';state.page=1;leaveSelection();await refresh({pushUrl:true});
}
$('primary-nav').onclick=action(async e=>{
  const b=e.target.closest('[data-view]');if(!b)return;
  await switchPrimaryView(b.dataset.view);
});
$('group-nav').onclick=action(async e=>{const b=e.target.closest('[data-group]');if(!b)return;closePopovers();state.group=b.dataset.group;state.view='all';state.page=1;leaveSelection();await refresh({pushUrl:true});});
if($('groups-all-reset'))$('groups-all-reset').onclick=action(async()=>{closePopovers();state.group='';state.view='all';state.page=1;leaveSelection();await refresh({pushUrl:true});});
if($('orientation-filter'))$('orientation-filter').onclick=action(async e=>{
  const b=e.target.closest('[data-orientation]');if(!b)return;
  state.orientation=b.dataset.orientation||'';state.page=1;leaveSelection();await refresh({pushUrl:true});
});
if($('tag-filter-list'))$('tag-filter-list').onclick=action(async e=>{
  const b=e.target.closest('[data-filter-tag]');if(!b)return;
  const tag=b.dataset.filterTag;if(!tag)return;
  state.tag=state.tag.toLowerCase()===tag.toLowerCase()?'':tag;
  state.page=1;leaveSelection();await refresh({pushUrl:true});
});
if($('tag-filter-more'))$('tag-filter-more').onclick=()=>{state.tagsExpanded=!state.tagsExpanded;renderFilterBar();};
if($('filter-reset'))$('filter-reset').onclick=action(async()=>{
  clearTimeout(searchTimer);state.orientation='';state.tag='';state.q='';state.page=1;
  if($('search'))$('search').value='';
  leaveSelection();syncSearchClear();await refresh({pushUrl:true});
});
let searchTimer;
function syncSearchClear(){
  const has=Boolean($('search')?.value);
  const button=$('search-clear');if(button)button.hidden=!has;
  $('search')?.closest?.('.search-box')?.classList?.toggle?.('has-value',has);
}
function clearSearch({focus=true}={}){
  clearTimeout(searchTimer);
  const input=$('search');
  if(input)input.value='';
  state.q='';state.page=1;leaveSelection();syncSearchClear();renderReelScopeOptions();
  if(focus)input?.focus?.();
  return refresh();
}
$('search').oninput=()=>{syncSearchClear();renderReelScopeOptions();clearTimeout(searchTimer);searchTimer=setTimeout(()=>{state.q=$('search').value.trim();state.page=1;leaveSelection();refresh().catch(report);},200);};
if($('search-clear'))$('search-clear').onclick=action(()=>clearSearch({focus:true}));
syncSearchClear();
$('sort').onchange=action(async()=>{state.sort=$('sort').value;state.page=1;await refresh({pushUrl:true});});
$('pagination').onclick=action(async e=>{const b=e.target.closest('[data-page]');if(!b||b.disabled)return;await goToPage(b.dataset.page);});
// 输入页码后按回车或点“跳转”。空输入视为不跳转，保持当前页。
$('pagination').onsubmit=action(async e=>{
  e.preventDefault();
  const input=$('pagination-jump-input');
  const typed=input?input.value.trim():'';
  if(!/^\d+$/.test(typed)){if(input){input.value=state.page;if(typed)toast('请输入 1 到 '+state.pages+' 之间的页码',true);}return;}
  await goToPage(typed);
  if(input&&document.activeElement===input)input.select();
});
$('select-mode').onclick=action(async()=>{state.selecting=true;stopPreview();await refresh({syncUrl:false});});
$('cancel-selection').onclick=action(async()=>{leaveSelection();await refresh({syncUrl:false});});
$('select-all').onclick=()=>{
  if(state.items.length>0&&state.items.every(v=>state.selected.has(v.id)))state.selected.clear();
  else for(const v of state.items)state.selected.add(v.id);
  state.lastSelectedId=null;
  document.querySelectorAll('[data-select]').forEach(x=>x.checked=state.selected.has(x.dataset.select));renderSelection();
};
function applySelectionToggle(id,checked,shiftKey=false){
  if(!id)return;
  if(shiftKey&&state.lastSelectedId){
    const from=state.items.findIndex(v=>v.id===state.lastSelectedId);
    const to=state.items.findIndex(v=>v.id===id);
    if(from>=0&&to>=0){
      const [start,end]=from<=to?[from,to]:[to,from];
      for(let i=start;i<=end;i++){
        if(checked)state.selected.add(state.items[i].id);
        else state.selected.delete(state.items[i].id);
      }
      state.lastSelectedId=id;
      document.querySelectorAll('[data-select]').forEach(x=>x.checked=state.selected.has(x.dataset.select));
      renderSelection();
      return;
    }
  }
  if(checked)state.selected.add(id);else state.selected.delete(id);
  state.lastSelectedId=id;
  document.querySelectorAll('[data-select]').forEach(x=>x.checked=state.selected.has(x.dataset.select));
  renderSelection();
}
$('move-selected').onclick=action(async()=>{await api('/api/videos/move','POST',{ids:[...state.selected],groupId:$('move-group').value||null});leaveSelection();await refresh();toast('视频已移动');});
async function batchFavorite(favorite){
  const ids=[...state.selected];if(!ids.length)return;
  await api('/api/videos/favorite','POST',{ids,favorite});
  leaveSelection();await refresh();toast(favorite?`已收藏 ${ids.length} 个视频`:`已取消收藏 ${ids.length} 个视频`);
}
if($('favorite-selected'))$('favorite-selected').onclick=action(()=>batchFavorite(true));
if($('unfavorite-selected'))$('unfavorite-selected').onclick=action(()=>batchFavorite(false));
if($('tag-selected'))$('tag-selected').onclick=()=>{
  const count=state.selected.size;if(!count)return;
  if($('batch-tag-summary'))$('batch-tag-summary').textContent=`将为已选的 ${count} 个视频追加标签，不会覆盖已有标签。`;
  if($('batch-tag-input'))$('batch-tag-input').value='';
  const suggestions=$('batch-tag-suggestions');
  if(suggestions){
    const list=(state.tags||[]).slice(0,30);
    suggestions.innerHTML=list.map(entry=>`<button type="button" class="tag-suggestion" data-batch-tag="${escapeHtml(entry.tag)}">＋ ${escapeHtml(tagLabel(entry))}</button>`).join('');
    suggestions.classList.toggle('hidden',list.length===0);
  }
  $('batch-tag-dialog')?.showModal?.();
  $('batch-tag-input')?.focus?.();
};
if($('batch-tag-suggestions'))$('batch-tag-suggestions').onclick=e=>{
  const button=e.target.closest('[data-batch-tag]');if(!button)return;
  const input=$('batch-tag-input');if(!input)return;
  input.value=mergeTags(parseTagInput(input.value),[button.dataset.batchTag]).join(', ');
  input.focus?.();
};
if($('batch-tag-form'))$('batch-tag-form').onsubmit=action(async e=>{
  e.preventDefault();
  const ids=[...state.selected];if(!ids.length)return;
  const tags=parseTagInput($('batch-tag-input')?.value||'');
  if(!tags.length){toast('请输入要添加的标签',true);return;}
  await api('/api/videos/tags','POST',{ids,tags});
  $('batch-tag-dialog')?.close?.();
  leaveSelection();await refresh();toast(`已为 ${ids.length} 个视频添加 ${tags.length} 个标签`);
});
$('delete-selected').onclick=action(async()=>{
  const count=state.selected.size;if(!count)return;
  if(!await confirm(`删除选中的 ${count} 个视频？`,`确认后将永久删除映库中这 ${count} 个视频和封面。你上传前的原文件不会受到影响。`))return;
  stopPreview();
  const button=$('delete-selected');button.disabled=true;button.textContent='正在删除…';
  try{
    const result=await api('/api/videos/delete','POST',{ids:[...state.selected]});
    leaveSelection();
    if(result.failed?.length)toast(`已删除 ${result.deleted} 个，${result.failed.length} 个失败：${result.failed.map(x=>x.title).join('、')}。请关闭占用文件的程序后，从该视频的更多操作中重试删除。`,true);
    else toast(`已删除 ${count} 个视频`);
  }finally{button.textContent='删除';await refresh();}
});
$('edit-form').onsubmit=action(async e=>{
  e.preventDefault();const submit=e.submitter;
  if(coverPicker.busy){toast('封面正在生成，请稍后保存');return;}
  const editingId=state.editing,ticket=editRequest,cover=coverPicker.cover||$('edit-cover').files[0];if(!editingId)return;
  // 已选标签 + 输入框里还没提交的文字一起保存；自己写的新标签下次会出现在候选里
  const tags=collectTags();
  if(tags===null)return;
  editSaving=true;submit.disabled=true;
  try{await api(`/api/videos/${editingId}`,'PATCH',{title:$('edit-title').value,tags,groupId:$('edit-group').value||null});
  if(cover)await api(`/api/videos/${editingId}/cover`,'PUT',cover);
  if(ticket!==editRequest)return;
  $('edit-dialog').close();state.draftTags=[];await refresh();toast(`视频资料已保存 · ${tags.length} 个标签`);}catch(error){if(ticket===editRequest)$('cover-frame-status').textContent='保存未完成：'+error.message+'。已选封面仍保留，可重试。';throw error;}finally{if(ticket===editRequest||!state.editing){editSaving=false;submit.disabled=coverPicker.busy;}}
});
$('group-form').onsubmit=action(async e=>{e.preventDefault();await api(state.editingGroup?`/api/groups/${state.editingGroup}`:'/api/groups',state.editingGroup?'PATCH':'POST',{name:$('group-name').value});$('group-dialog').close();await refresh();toast('分组已保存');});
$('delete-group').onclick=action(async()=>{const id=state.editingGroup;if(!await confirm('删除这个分组？','分组内的视频将移到“未分组”，不会删除任何视频文件。'))return;await api(`/api/groups/${id}`,'DELETE');$('group-dialog').close();if(state.group===id)state.group='';await refresh();toast('分组已删除，视频已保留');});
const player=setupPlayer({refresh,edit,onOpen:()=>{stopPreview();stopHeroPreview();},onTagClick:tag=>{state.tag=tag;state.page=1;leaveSelection();refresh({pushUrl:true}).catch(report);toast(`已按标签“${tag}”筛选`);}});
if($('hero-bg-img'))$('hero-bg-img').onload=()=>{
  const img=$('hero-bg-img'),hero=$('continue-hero');
  if(!img||!hero||!(img.naturalWidth>0&&img.naturalHeight>0))return;
  const ratio=img.naturalWidth/img.naturalHeight;
  const portrait=ratio<0.95;
  hero.classList?.toggle?.('is-portrait',portrait);
  $('hero-media-frame')?.style?.setProperty?.('--hero-ratio',String(Math.max(0.45,Math.min(0.95,ratio))));
  if($('hero-orient-pill'))$('hero-orient-pill').textContent=heroOrientText(portrait);
  syncHeroWings(portrait);
};
if($('continue-hero')){
  let heroSwipedUntil=0;
  $('continue-hero').onclick=action(async e=>{
    if(Date.now()<heroSwipedUntil||!state.heroVideo||e?.target?.closest?.('button,a,#hero-recent-wrap'))return;
    await openHeroPlayer();
  });
  $('continue-hero').addEventListener?.('wheel',e=>{
    const hero=$('continue-hero');
    if(!hero||!isStageModeActive()||hero.classList?.contains?.('is-collapsing'))return;
    if(e.ctrlKey||e.metaKey||hasOpenPopover()||document.querySelector?.('dialog[open]'))return;
    if((state.heroCandidates?.length||0)<=1)return;
    const dy=Number(e.deltaY)||0,dx=Number(e.deltaX)||0;
    if(Math.abs(dy)<4||Math.abs(dy)<Math.abs(dx))return;
    e.preventDefault?.();
    const now=Date.now();
    if(now<heroWheelLockUntil)return;
    heroWheelLockUntil=now+340;
    stepHero(dy>0?1:-1);
  },{passive:false});
  let heroTouchStart=null;
  $('continue-hero').addEventListener?.('touchstart',e=>{
    const t=e.touches?.[0];
    if(e.touches?.length!==1||!t||!isStageModeActive()||hasMobileOverlayOpen()||e.target?.closest?.('#mobile-dock, #mobile-more-sheet, .glass-popover')){heroTouchStart=null;return;}
    heroTouchStart={x:t.clientX,y:t.clientY};
  },{passive:true});
  $('continue-hero').addEventListener?.('touchmove',e=>{
    if((e.touches?.length||0)!==1)heroTouchStart=null;
  },{passive:true});
  $('continue-hero').addEventListener?.('touchcancel',()=>{heroTouchStart=null;},{passive:true});
  $('continue-hero').addEventListener?.('touchend',e=>{
    if(!heroTouchStart||!isStageModeActive()||hasMobileOverlayOpen()){heroTouchStart=null;return;}
    const t=e.changedTouches?.[0];
    const dx=(t?.clientX??heroTouchStart.x)-heroTouchStart.x;
    const dy=(t?.clientY??heroTouchStart.y)-heroTouchStart.y;
    heroTouchStart=null;
    if(Math.abs(dx)>44&&Math.abs(dx)>Math.abs(dy)*1.4){
      heroSwipedUntil=Date.now()+320;
      stepHero(dx<0?1:-1);
    }else if(isMobileTouchViewport()&&dy<-56&&Math.abs(dy)>Math.abs(dx)*1.35&&!$('continue-hero')?.classList?.contains?.('is-collapsing')){
      heroSwipedUntil=Date.now()+320;
      collapseHeroWithMotion(()=>window.scrollTo?.({top:0,behavior:'auto'}));
    }
  },{passive:true});
}
let listPullStart=null;
function canPullExpandHero(){
  return isMobileTouchViewport()&&!isStageModeActive()&&shouldShowContinueHero()&&Boolean(state.heroVideo)&&isHeroCollapsed()&&!state.selecting&&!hasMobileOverlayOpen();
}
document.addEventListener?.('touchstart',e=>{
  if(!canPullExpandHero()||e.touches?.length!==1||getPageScrollTop()>2){listPullStart=null;return;}
  if(e.target?.closest?.('#mobile-dock, #mobile-more-sheet, .glass-popover, .card-menu, input, select, textarea')){listPullStart=null;return;}
  const t=e.touches[0];
  listPullStart=t?{x:t.clientX,y:t.clientY}:null;
},{passive:true});
document.addEventListener?.('touchmove',e=>{
  if(!listPullStart)return;
  if((e.touches?.length||0)!==1||getPageScrollTop()>4)listPullStart=null;
},{passive:true});
document.addEventListener?.('touchcancel',()=>{listPullStart=null;},{passive:true});
document.addEventListener?.('touchend',e=>{
  if(!listPullStart)return;
  const start=listPullStart;
  listPullStart=null;
  if(!canPullExpandHero()||getPageScrollTop()>2)return;
  const t=e.changedTouches?.[0];
  const dx=(t?.clientX??start.x)-start.x;
  const dy=(t?.clientY??start.y)-start.y;
  if(dy>64&&dy>Math.abs(dx)*1.35)expandHeroWithMotion();
},{passive:true});
if($('hero-wing-prev'))$('hero-wing-prev').onclick=e=>{
  e?.stopPropagation?.();
  stepHero(-1);
};
if($('hero-wing-next'))$('hero-wing-next').onclick=e=>{
  e?.stopPropagation?.();
  stepHero(1);
};
if($('hero-recent-strip'))$('hero-recent-strip').onclick=e=>{
  const btn=e.target?.closest?.('[data-hero-pick]');
  if(!btn)return;
  e.stopPropagation?.();
  selectHeroById(btn.dataset.heroPick);
};
if($('hero-media-frame'))$('hero-media-frame').onclick=action(async e=>{e?.stopPropagation?.();await openHeroPlayer();});
if($('hero-play'))$('hero-play').onclick=action(async e=>{e?.stopPropagation?.();await openHeroPlayer();});
if($('hero-collapsed-play'))$('hero-collapsed-play').onclick=action(async()=>{await openHeroPlayer();});
if($('hero-favorite'))$('hero-favorite').onclick=action(async e=>{
  e?.stopPropagation?.();
  if(!state.heroVideo)return;
  const cur=state.heroVideo,prevFav=Boolean(cur.favorite),nextFav=!prevFav;
  const btn=$('hero-favorite');
  if(nextFav){
    btn.classList?.remove?.('is-fav-pop');
    void btn.offsetWidth;
    btn.classList?.add?.('is-fav-pop');
    btn.addEventListener?.('animationend',()=>btn.classList?.remove?.('is-fav-pop'),{once:true});
  }
  if(isFavoritesHero()&&!nextFav){
    const list=state.heroCandidates||[],idx=list.findIndex(item=>item.id===cur.id);
    const nextItem=list[idx+1]||list[idx-1]||null;
    state.heroSelectedByView.favorites=nextItem?.id||null;
    await api(`/api/videos/${cur.id}`,'PATCH',{favorite:nextFav});
    await refresh({syncUrl:false});
    return;
  }
  const applyLocalFavorite=fav=>{
    cur.favorite=fav;
    for(const item of state.heroCandidates||[])if(item&&item.id===cur.id)item.favorite=fav;
    for(const item of state.items||[])if(item&&item.id===cur.id)item.favorite=fav;
    if(state.heroVideo?.id===cur.id){
      btn.classList?.toggle?.('is-favorite',fav);
      if($('hero-favorite-label'))$('hero-favorite-label').textContent=fav?'已收藏':'收藏';
    }
    const cardFav=$('video-grid')?.querySelector?.(`[data-favorite="${cur.id}"]`);
    if(cardFav){
      cardFav.classList?.toggle?.('is-favorite',fav);
      cardFav.setAttribute?.('aria-label',`${fav?'取消收藏':'收藏'} ${cur.title||''}`);
    }
  };
  const prevTotal=state.favoritesTotal;
  const nextTotal=Math.max(0,prevTotal+(nextFav?1:-1));
  state.favoritesTotal=nextTotal;
  if($('favorite-count'))$('favorite-count').textContent=nextTotal;
  applyLocalFavorite(nextFav);
  try{
    await api(`/api/videos/${cur.id}`,'PATCH',{favorite:nextFav});
  }catch(err){
    state.favoritesTotal=prevTotal;
    if($('favorite-count'))$('favorite-count').textContent=prevTotal;
    applyLocalFavorite(prevFav);
    throw err;
  }
});
if($('hero-collapse'))$('hero-collapse').onclick=e=>{
  e?.stopPropagation?.();
  collapseHeroWithMotion();
};
if($('hero-expand'))$('hero-expand').onclick=()=>{
  expandHeroWithMotion();
  window.scrollTo?.({top:0,behavior:'smooth'});
};
window.addEventListener?.('pagehide',stopHeroPreview);
document.addEventListener?.('visibilitychange',()=>{
  if(document.hidden)stopHeroPreview();
  else if(heroNeedsPreviewStart())scheduleHeroAutoplay(200);
});
// 顶栏与内联筛选浮层统一开关（分组 / 工具 / 刷视频选项 / 标签筛选）
const POPOVERS=[['groups-trigger','groups-popover'],['tools-trigger','tools-popover'],['reel-menu-trigger','reel-popover'],['filter-trigger','filter-popover']];
if($('tools-popover'))$('tools-popover').hidden=true;
function hasOpenPopover(){return POPOVERS.some(([,popId])=>{const p=$(popId);return Boolean(p&&!p.hidden);});}
function closePopovers(exceptPopoverId=null){
  for(const [triggerId,popId] of POPOVERS){
    if(popId===exceptPopoverId)continue;
    const pop=$(popId),trigger=$(triggerId);
    if(pop)pop.hidden=true;
    trigger?.setAttribute?.('aria-expanded','false');
  }
  if(!exceptPopoverId&&heroNeedsPreviewStart())scheduleHeroAutoplay(200);
}
function togglePopover(triggerId,popoverId){
  const pop=$(popoverId),trigger=$(triggerId);
  if(!pop||!trigger)return;
  const willOpen=Boolean(pop.hidden);
  closePopovers(willOpen?popoverId:null);
  if(willOpen){stopPreview();stopHeroPreview();}
  pop.hidden=!willOpen;
  trigger.setAttribute?.('aria-expanded',String(willOpen));
}
for(const [triggerId,popId] of POPOVERS){
  const trigger=$(triggerId);
  if(trigger)trigger.onclick=e=>{e?.stopPropagation?.();togglePopover(triggerId,popId);};
}
let mobileSheetTimer=null;
function closeMobileMoreSheet(){
  const sheet=$('mobile-more-sheet');
  if(!sheet||sheet.hidden)return;
  clearTimeout(mobileSheetTimer);mobileSheetTimer=null;
  document.body?.classList?.remove?.('mobile-sheet-open');
  $('mobile-more-trigger')?.setAttribute?.('aria-expanded','false');
  sheet.classList?.remove?.('is-open');
  if(canAnimateHero()){
    sheet.classList?.add?.('is-closing');
    mobileSheetTimer=setTimeout(()=>{
      mobileSheetTimer=null;
      sheet.classList?.remove?.('is-closing');
      sheet.hidden=true;
    },220);
  }else{
    sheet.classList?.remove?.('is-closing');
    sheet.hidden=true;
  }
  if(heroNeedsPreviewStart())scheduleHeroAutoplay(200);
}
function openMobileMoreSheet(){
  const sheet=$('mobile-more-sheet');
  if(!sheet)return;
  clearTimeout(mobileSheetTimer);mobileSheetTimer=null;
  closePopovers();stopPreview();stopHeroPreview();
  const panel=sheet.querySelector?.('.mobile-sheet-panel');
  if(panel){panel.style.transition='';panel.style.transform='';}
  sheet.classList?.remove?.('is-closing');
  sheet.hidden=false;
  void sheet.offsetWidth;
  sheet.classList?.add?.('is-open');
  document.body?.classList?.add?.('mobile-sheet-open');
  $('mobile-more-trigger')?.setAttribute?.('aria-expanded','true');
  syncMobileUi();
}
function closeMobileSearch({clear=false}={}){
  document.body?.classList?.remove?.('mobile-search-open');
  $('mobile-search-toggle')?.setAttribute?.('aria-expanded','false');
  if(clear&&($('search')?.value||state.q))clearSearch({focus:false}).catch(report);
}
function syncMobileUi(){
  const dock=$('mobile-dock');
  if(dock){
    let activeIdx=-1;
    const btns=[...(dock.querySelectorAll?.('[data-mobile-view]')||[])];
    btns.forEach((btn,i)=>{
      const on=!state.group&&state.view===btn.dataset.mobileView;
      btn.classList?.toggle?.('active',on);
      if(on){
        const explicit=btn.dataset?.dockIndex;
        activeIdx=explicit!==undefined&&explicit!==''&&Number.isFinite(Number(explicit))?Number(explicit):i;
      }
    });
    dock.classList?.toggle?.('has-no-active',activeIdx<0);
    if(activeIdx>=0)dock.style?.setProperty?.('--dock-idx',String(activeIdx));
  }
  document.body?.classList?.toggle?.('mobile-selecting',Boolean(state.selecting));
  $('mobile-search-toggle')?.classList?.toggle?.('has-dot',Boolean(state.q));
  $('mobile-more-trigger')?.classList?.toggle?.('has-dot',Boolean(state.group||state.tag||state.orientation));
  const groupName=state.group==='ungrouped'?'未分组':state.group?(state.groups.find(g=>g.id===state.group)?.name||'分组'):'';
  const orientName=state.orientation==='portrait'?'竖屏':state.orientation==='landscape'?'横屏':'';
  const activeParts=[groupName,state.q?`搜索“${state.q}”`:'',orientName,state.tag?`#${state.tag}`:''].filter(Boolean);
  if($('mobile-active-strip'))$('mobile-active-strip').hidden=activeParts.length===0;
  if($('mobile-active-label'))$('mobile-active-label').textContent=activeParts.join(' · ');
  const sheet=$('mobile-more-sheet');
  if(sheet){
    for(const btn of sheet.querySelectorAll?.('[data-mobile-orientation]')||[]){
      btn.setAttribute?.('aria-pressed',String((btn.dataset.mobileOrientation||'')===state.orientation));
    }
  }
  if($('mobile-sort'))$('mobile-sort').value=state.sort;
  if($('mobile-sheet-groups-val'))$('mobile-sheet-groups-val').textContent=groupName||'全部';
  if($('mobile-sheet-tags-val'))$('mobile-sheet-tags-val').textContent=state.tag?`#${state.tag}`:'全部';
}
if($('mobile-dock'))$('mobile-dock').onclick=action(async e=>{
  const viewBtn=e.target.closest?.('[data-mobile-view]');
  if(viewBtn){await switchPrimaryView(viewBtn.dataset.mobileView);return;}
  if(e.target.closest?.('[data-mobile-reel]')){
    closeMobileMoreSheet();closePopovers();stopPreview();stopHeroPreview();
    reel.open();
  }
});
if($('mobile-reel-fab'))$('mobile-reel-fab').onclick=()=>{
  closeMobileMoreSheet();closePopovers();stopPreview();stopHeroPreview();
  reel.open();
};
const mobileSheetPanel=$('mobile-more-sheet')?.querySelector?.('.mobile-sheet-panel');
if(mobileSheetPanel){
  let sheetDrag=null;
  const resetSheetDrag=()=>{
    sheetDrag=null;
    mobileSheetPanel.style.transition='';
    mobileSheetPanel.style.transform='';
  };
  mobileSheetPanel.addEventListener?.('touchstart',e=>{
    const sheet=$('mobile-more-sheet');
    if(!sheet||sheet.hidden||e.touches?.length!==1)return;
    if(e.target?.closest?.('select,input,textarea'))return;
    const t=e.touches[0];
    if(!t)return;
    sheetDrag={startY:t.clientY,startX:t.clientX,dy:0,dragging:false};
  },{passive:true});
  mobileSheetPanel.addEventListener?.('touchmove',e=>{
    if(!sheetDrag||e.touches?.length!==1){resetSheetDrag();return;}
    const t=e.touches[0];
    if(!t)return;
    const dy=t.clientY-sheetDrag.startY;
    const dx=Math.abs(t.clientX-sheetDrag.startX);
    if(!sheetDrag.dragging){
      if(dy>10&&dy>dx*1.2){
        sheetDrag.dragging=true;
        mobileSheetPanel.style.transition='none';
      }else if(dx>14||dy<-12){
        sheetDrag=null;
        return;
      }
    }
    if(sheetDrag.dragging){
      sheetDrag.dy=Math.max(0,dy);
      mobileSheetPanel.style.transform=`translateY(${sheetDrag.dy}px)`;
      if(e.cancelable)e.preventDefault?.();
    }
  },{passive:false});
  mobileSheetPanel.addEventListener?.('touchcancel',resetSheetDrag,{passive:true});
  mobileSheetPanel.addEventListener?.('touchend',()=>{
    if(!sheetDrag)return;
    const {dragging,dy}=sheetDrag;
    sheetDrag=null;
    if(!dragging)return;
    mobileSheetPanel.style.transition='';
    mobileSheetPanel.style.transform='';
    if(dy>70)closeMobileMoreSheet();
  },{passive:true});
}
if($('mobile-search-toggle'))$('mobile-search-toggle').onclick=()=>{
  closeMobileMoreSheet();closePopovers();
  const open=!document.body?.classList?.contains?.('mobile-search-open');
  document.body?.classList?.toggle?.('mobile-search-open',open);
  $('mobile-search-toggle')?.setAttribute?.('aria-expanded',String(open));
  if(open){$('search')?.focus?.();$('search')?.select?.();}
};
if($('mobile-search-cancel'))$('mobile-search-cancel').onclick=()=>closeMobileSearch({clear:true});
if($('mobile-more-trigger'))$('mobile-more-trigger').onclick=e=>{
  e?.stopPropagation?.();
  const sheet=$('mobile-more-sheet');
  if(!sheet)return;
  if(sheet.hidden)openMobileMoreSheet();else closeMobileMoreSheet();
};
if($('mobile-more-sheet'))$('mobile-more-sheet').onclick=action(async e=>{
  const sheet=$('mobile-more-sheet');
  if(e.target===sheet){closeMobileMoreSheet();return;}
  const orientBtn=e.target.closest?.('[data-mobile-orientation]');
  if(orientBtn){
    state.orientation=orientBtn.dataset.mobileOrientation||'';state.page=1;leaveSelection();
    closeMobileMoreSheet();await refresh({pushUrl:true});return;
  }
  if(e.target.closest?.('#mobile-sheet-groups')){e?.stopPropagation?.();closeMobileMoreSheet();togglePopover('groups-trigger','groups-popover');return;}
  if(e.target.closest?.('#mobile-sheet-tags')){e?.stopPropagation?.();closeMobileMoreSheet();togglePopover('filter-trigger','filter-popover');return;}
  if(e.target.closest?.('#mobile-sheet-triage')){closeMobileMoreSheet();return openTriage();}
  if(e.target.closest?.('#mobile-sheet-dedupe')){closeMobileMoreSheet();return openDedupe();}
  if(e.target.closest?.('#mobile-sheet-compress')){closeMobileMoreSheet();return toggleCompression();}
  if(e.target.closest?.('#mobile-sheet-upload')){closeMobileMoreSheet();showUpload();return;}
  if(e.target.closest?.('#mobile-sheet-reel-landscape')){closeMobileMoreSheet();closePopovers();stopPreview();stopHeroPreview();reelLandscape.open();return;}
  if(e.target.closest?.('#mobile-sheet-select')){closeMobileMoreSheet();state.selecting=true;stopPreview();stopHeroPreview();await refresh({syncUrl:false});return;}
  if(e.target.closest?.('#mobile-sheet-help')){closeMobileMoreSheet();$('help-dialog')?.showModal?.();}
});
if($('mobile-sort'))$('mobile-sort').onchange=action(async()=>{
  state.sort=$('mobile-sort').value;
  if($('sort'))$('sort').value=state.sort;
  state.page=1;closeMobileMoreSheet();await refresh({pushUrl:true});
});
if($('mobile-active-clear'))$('mobile-active-clear').onclick=action(async()=>{
  clearTimeout(searchTimer);
  state.group='';state.orientation='';state.tag='';state.q='';state.page=1;
  if($('search'))$('search').value='';
  leaveSelection();syncSearchClear();closeMobileSearch();await refresh({pushUrl:true});
});
// 悬浮回到顶部按钮 & 刷片悬浮按钮滚动淡出
let backToTopRaf=0,fabLastScrollY=getPageScrollTop(),fabRestoreTimer=null;
function syncReelFabOnScroll(){
  const fab=$('mobile-reel-fab');
  if(!fab)return;
  const y=getPageScrollTop();
  clearTimeout(fabRestoreTimer);fabRestoreTimer=null;
  if(y>fabLastScrollY+6&&y>24){
    fab.classList?.add?.('is-dimmed');
    fabRestoreTimer=setTimeout(()=>{fabRestoreTimer=null;fab.classList?.remove?.('is-dimmed');},900);
  }else if(y<fabLastScrollY-4||y<=24){
    fab.classList?.remove?.('is-dimmed');
  }
  fabLastScrollY=y;
}
function syncBackToTop(){
  backToTopRaf=0;
  const button=$('back-to-top');
  if(button)button.hidden=(Number(window.scrollY)||0)<480;
  syncReelFabOnScroll();
}
function scheduleBackToTopSync(){
  if(typeof window.requestAnimationFrame==='function'){
    if(!backToTopRaf)backToTopRaf=window.requestAnimationFrame(syncBackToTop);
  }else{
    syncBackToTop();
  }
}
window.addEventListener?.('scroll',scheduleBackToTopSync,{passive:true});
syncBackToTop();
if($('back-to-top'))$('back-to-top').onclick=()=>window.scrollTo?.({top:0,behavior:window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches?'auto':'smooth'});
function reelScopeSnapshot(){
  const select=$('reel-scope'),q=$('search')?.value?.trim()??state.q;
  const choice=select?.value||'current',base={view:'all',sort:state.sort};
  if(choice==='group'&&state.group)return {name:'分组',label:'分组：'+(state.group==='ungrouped'?'未分组':state.groups.find(g=>g.id===state.group)?.name||'当前分组'),query:{...base,group:state.group}};
  if(choice==='search'&&q)return {name:'搜索',label:`全库搜索：“${q}”`,query:{...base,q}};
  if(choice==='favorites')return {name:'收藏',label:'我的收藏',query:{...base,view:'favorites'}};
  if(choice==='all')return {name:'全库',label:'全部视频',query:base};
  const parts=[title(),q?`搜索“${q}”`:'',state.tag?`#${state.tag}`:''].filter(Boolean);
  return {name:'当前列表',label:parts.join(' · '),query:{...base,view:state.view,group:state.group,q,tag:state.tag}};
}
const prefetchedVideos=new Set();
let prefetchInFlight=0,prefetchIdleTimer=null;
function prefetchVideo(id){
  if(!id||prefetchedVideos.has(id)||prefetchInFlight>=2)return;
  if(typeof fetch!=='function'||!/^https?:$/i.test(String(globalThis.location?.protocol||'')))return;
  if(prefetchedVideos.size>=24){
    const first=prefetchedVideos.values().next().value;
    if(first)prefetchedVideos.delete(first);
  }
  prefetchedVideos.add(id);
  prefetchInFlight++;
  fetch(`/media/${encodeURIComponent(id)}`,{headers:{Range:'bytes=0-1048575'},credentials:'same-origin',priority:'low'})
    .then(r=>r.arrayBuffer().catch(()=>{}))
    .catch(()=>{prefetchedVideos.delete(id);})
    .finally(()=>{prefetchInFlight=Math.max(0,prefetchInFlight-1);});
}
function scheduleVideoPrefetch(){
  globalThis.clearTimeout?.(prefetchIdleTimer);
  prefetchIdleTimer=null;
  if(state.selecting||!/^https?:$/i.test(String(globalThis.location?.protocol||'')))return;
  const targets=[];
  if(state.heroVideo?.id&&state.heroVideo.state==='ready'&&!state.heroVideo.missing)targets.push(state.heroVideo.id);
  for(const v of state.items||[]){
    if(targets.length>=3)break;
    if(v?.id&&v.state==='ready'&&!v.missing&&!targets.includes(v.id))targets.push(v.id);
  }
  if(!targets.length)return;
  let i=0;
  const pump=()=>{
    if(i>=targets.length){prefetchIdleTimer=null;return;}
    prefetchVideo(targets[i++]);
    prefetchIdleTimer=globalThis.setTimeout?.(pump,450)??null;
  };
  prefetchIdleTimer=globalThis.setTimeout?.(pump,500)??null;
}
function renderReelScopeOptions(){
  const select=$('reel-scope');if(!select)return;
  const q=$('search')?.value?.trim()??state.q;
  const groupOption=select.querySelector('option[value="group"]'),searchOption=select.querySelector('option[value="search"]');
  if(groupOption){groupOption.disabled=!state.group;groupOption.textContent=state.group?'当前分组':'当前分组（先选分组）';}
  if(searchOption){searchOption.disabled=!q;searchOption.textContent=q?'搜索结果（全库）':'搜索结果（先输入文字）';}
  if((select.value==='group'&&!state.group)||(select.value==='search'&&!q))select.value='current';
  const scope=reelScopeSnapshot();select.title='本轮范围：'+scope.label;
  for(const [id,mode] of [['reel-button','竖屏'],['reel-landscape-button','横屏']]){const button=$(id);if(button)button.title=id==='reel-button'?`刷${mode} · ${scope.label}（快捷键 R）`:`刷${mode} · ${scope.label}`;}
}
$('reel-scope')?.addEventListener('change',renderReelScopeOptions);
renderReelScopeOptions();
const reel=setupReel({refresh,orientation:'portrait',getScope:reelScopeSnapshot});
function submitLogout(){const form=document.createElement('form');form.method='POST';form.action='/logout';document.body.append(form);form.submit();}
// 局域网访问时提供「退出这台设备」：本机访问不需要
if(isLanSession()){
  for(const id of ['logout-button','mobile-sheet-logout']){
    const btn=$(id);
    if(btn){btn.hidden=false;btn.onclick=submitLogout;}
  }
}
const reelLandscape=setupReel({refresh,orientation:'landscape',getScope:reelScopeSnapshot});
$('reel-button').onclick=()=>{closePopovers();stopPreview();stopHeroPreview();reel.open();};
$('reel-landscape-button').onclick=()=>{closePopovers();stopPreview();stopHeroPreview();reelLandscape.open();};
setupUploads({currentGroup:()=>state.group&&state.group!=='ungrouped'?state.group:'',refresh,openVideo:id=>{void player.open(id).catch(report);}});
attachPreviews($('video-grid'),()=>state.selecting,{onOpen:stopHeroPreview});
// 部分旧视频没有记录画面宽高，先用 16:9 排一版；封面加载后按封面的真实比例修正卡片形状并重排
$('video-grid').addEventListener('load',e=>{if(e.target.tagName==='IMG')syncCardRatio(e.target);},true);
$('video-grid').addEventListener('error',e=>{if(e.target.tagName==='IMG')syncCardRatio(e.target);},true);
// 手指刚按下或鼠标指向卡片/巨幕时提前预热前 1MB 视频头与首帧，点进播放器更快开播
$('video-grid').addEventListener?.('pointerdown',e=>{
  const card=e.target?.closest?.('.video-card');
  if(card?.dataset?.id)prefetchVideo(card.dataset.id);
},{passive:true});
$('video-grid').addEventListener?.('pointerenter',e=>{
  const card=e.target?.closest?.('.video-card');
  if(card?.dataset?.id)prefetchVideo(card.dataset.id);
},true);
$('continue-hero')?.addEventListener?.('pointerdown',()=>{
  if(state.heroVideo?.id)prefetchVideo(state.heroVideo.id);
},{passive:true});
// 窗口尺寸变化时重新分行
if(typeof ResizeObserver==='function')new ResizeObserver(()=>scheduleRelayout()).observe($('video-grid'));
else window.addEventListener('resize',scheduleRelayout);
window.addEventListener?.('resize',()=>{
  const nextOrient=preferredAllHeroOrientation();
  if(nextOrient===lastAllHeroOrientation)return;
  lastAllHeroOrientation=nextOrient;
  if(shouldShowContinueHero()&&!isFavoritesHero()&&!isRecentHero()){
    state.heroSelectedByView.all=null;
    refresh({syncUrl:false}).catch(report);
  }
});
function closeCardMenus(){document.querySelectorAll('.card-menu').forEach(n=>n.remove());}
function openCardMenu(card,{point=null}={}){
  const id=card?.dataset?.id;if(!id)return null;
  const v=state.items.find(item=>item.id===id);
  closeCardMenus();
  const div=document.createElement('div');
  div.className='card-menu';
  div.dataset.videoId=id;
  if(v?.state==='deleting'){
    div.innerHTML=`<button data-command="delete" class="danger-item">${icon('trash')}重试删除</button>`;
  }else{
    div.innerHTML=`<button data-command="edit">${icon('edit')}编辑资料</button><button data-command="preview">${icon('refresh')}重新生成预览</button><button data-command="delete" class="danger-item">${icon('trash')}删除视频</button>`;
  }
  if(point){
    div.classList.add('context-menu');
    (document.body||card).append(div);
    const rect=div.getBoundingClientRect?.()||{width:170,height:180};
    const vw=Number(window.innerWidth)||1024,vh=Number(window.innerHeight)||768;
    const left=Math.max(8,Math.min(point.x,vw-(rect.width||170)-8));
    const top=Math.max(8,Math.min(point.y,vh-(rect.height||180)-8));
    div.style.left=`${left}px`;div.style.top=`${top}px`;
    return div;
  }
  card.append(div);
  const cardRect=card.getBoundingClientRect?.(),menuRect=div.getBoundingClientRect?.(),vh=Number(window.innerHeight)||0;
  if(vh>0&&cardRect&&menuRect&&cardRect.bottom+menuRect.height+12>vh&&cardRect.top>menuRect.height+12){
    div.classList.add('open-up');
  }else{
    div.scrollIntoView?.({block:'nearest'});
  }
  return div;
}
async function runCardCommand(id,cmd){
  if(!id||!cmd)return;
  const v=state.items.find(x=>x.id===id);
  if(cmd==='edit'){await edit(id);}
  else if(cmd==='delete'){if(!v)return;if(await confirm('删除这个视频？',`确认后将永久删除映库中的“${v.title}”和封面。你上传前的原文件不会受到影响。`)){await api(`/api/videos/${id}`,'DELETE');await refresh();toast('库内视频已删除');}}
  else if(cmd==='preview'){toast('正在生成预览');const meta=await extractPreview(`/media/${id}`);const patch={};if(meta.duration>0)patch.duration=meta.duration;if(meta.width>0&&meta.height>0){patch.width=meta.width;patch.height=meta.height;}if(Object.keys(patch).length)await api(`/api/videos/${id}`,'PATCH',patch);if(meta.cover)await api(`/api/videos/${id}/cover`,'PUT',meta.cover);await refresh();toast(meta.cover?'预览已更新':meta.warning||'未找到可用封面，原封面保留',!meta.cover);}
}
$('video-grid').onclick=action(async e=>{
  const select=e.target.closest('[data-select]'),favorite=e.target.closest('[data-favorite]'),tagBtn=e.target.closest('[data-tag]'),menu=e.target.closest('[data-menu]'),command=e.target.closest('[data-command]'),play=e.target.closest('[data-play]');
  if(select){applySelectionToggle(select.dataset.select,select.checked,Boolean(e.shiftKey));return;}
  if(tagBtn){const tag=tagBtn.dataset.tag;if(!tag)return;state.tag=state.tag.toLowerCase()===tag.toLowerCase()?'':tag;state.page=1;leaveSelection();await refresh({pushUrl:true});toast(state.tag?`已按标签“${tag}”筛选`:'已取消标签筛选');return;}
  if(favorite){const v=state.items.find(v=>v.id===favorite.dataset.favorite);await api(`/api/videos/${v.id}`,'PATCH',{favorite:!v.favorite});await refresh();return;}
  if(menu){const card=menu.closest('.video-card');const existing=card.querySelector('.card-menu');closeCardMenus();if(existing)return;openCardMenu(card);return;}
  if(command){const menuNode=command.closest('.card-menu');const id=menuNode?.dataset?.videoId||command.closest('.video-card')?.dataset?.id;const cmd=command.dataset.command;menuNode?.remove();await runCardCommand(id,cmd);return;}
  if(play){if(state.selecting){const id=play.dataset.play;applySelectionToggle(id,!state.selected.has(id),Boolean(e.shiftKey));}else{stopHeroPreview();await player.open(play.dataset.play);}}
});
$('video-grid').addEventListener?.('contextmenu',e=>{
  if(state.selecting||e.target?.closest?.('input,button.icon-button,button.card-tag'))return;
  const card=e.target?.closest?.('.video-card');if(!card)return;
  e.preventDefault();stopPreview();openCardMenu(card,{point:{x:e.clientX,y:e.clientY}});
});
$('video-grid').onkeydown=e=>{if(['Enter',' '].includes(e.key)&&e.target.classList.contains('thumbnail')){e.preventDefault();e.target.click();}};
document.addEventListener('click',action(async e=>{
  if(!e.target?.closest?.('.nav-popover-wrap,.reel-controls'))closePopovers();
  const cmdBtn=e.target?.closest?.('.card-menu.context-menu [data-command]');
  if(cmdBtn){const menuNode=cmdBtn.closest('.card-menu');const id=menuNode?.dataset?.videoId;const cmd=cmdBtn.dataset.command;closeCardMenus();await runCardCommand(id,cmd);return;}
  if(!e.target?.closest?.('[data-menu],.card-menu'))closeCardMenus();
}));
window.addEventListener?.('scroll',()=>{if(document.querySelector?.('.card-menu.context-menu'))closeCardMenus();},{passive:true});
document.addEventListener('keydown',e=>{
  const hasDialog=Boolean(document.querySelector?.('dialog[open]'));
  const typing=Boolean(e.target?.closest?.('input,textarea,select,[contenteditable="true"]'));
  if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='k'){e.preventDefault();$('search').focus();$('search').select?.();return;}
  if(e.key==='/'&&!e.ctrlKey&&!e.metaKey&&!e.altKey&&!hasDialog&&!typing){e.preventDefault();$('search').focus();$('search').select?.();return;}
  if(!hasDialog&&!e.ctrlKey&&!e.metaKey&&!e.altKey&&!typing){
    if(e.key==='['&&state.page>1){e.preventDefault();goToPage(state.page-1).catch(report);return;}
    if(e.key===']'&&state.page<state.pages){e.preventDefault();goToPage(state.page+1).catch(report);return;}
    if(!hasOpenPopover()&&!e.shiftKey){
      const k=String(e.key||'').toLowerCase();
      if(k==='u'){e.preventDefault?.();closePopovers();showUpload();return;}
      if(k==='g'&&shouldShowContinueHero()&&state.heroVideo&&!state.selecting){
        e.preventDefault?.();
        if(isStageModeActive())collapseHeroWithMotion();
        else{expandHeroWithMotion();window.scrollTo?.({top:0,behavior:'smooth'});}
        return;
      }
      if(k==='r'){e.preventDefault?.();closePopovers();stopPreview();stopHeroPreview();reel.open();return;}
      if(k==='s'){
        e.preventDefault?.();
        if(state.selecting){leaveSelection();refresh({syncUrl:false}).catch(report);}
        else{state.selecting=true;stopPreview();stopHeroPreview();refresh({syncUrl:false}).catch(report);}
        return;
      }
    }
  }
  if(e.key==='Escape'){
    closeCardMenus();
    if(!hasDialog&&document.body?.classList?.contains?.('mobile-sheet-open')){closeMobileMoreSheet();return;}
    if(!hasDialog&&document.body?.classList?.contains?.('mobile-search-open')){closeMobileSearch();return;}
    if(!hasDialog&&hasOpenPopover()){closePopovers();return;}
    if(!hasDialog&&document.activeElement===$('search')&&$('search').value){clearSearch({focus:true}).catch(report);return;}
    if(!hasDialog&&state.selecting){leaveSelection();refresh({syncUrl:false}).catch(report);}
  }
});
window.addEventListener?.('popstate',()=>{readUrlState();leaveSelection();refresh({syncUrl:false}).catch(report);});
async function start(){await initSession();readUrlState();await refresh({syncUrl:false});
  const context=document.modelContext;if(context?.registerTool){
    const lifecycle=new AbortController();window.addEventListener('pagehide',()=>lifecycle.abort(),{once:true});
    try{await context.registerTool({name:'search_local_video_library',title:'搜索映库',description:'按标题、标签和文件名搜索本机视频，并显示结果。',inputSchema:{type:'object',properties:{query:{type:'string',maxLength:200}},required:['query'],additionalProperties:false},annotations:{readOnlyHint:false,untrustedContentHint:true},async execute(input){if(typeof input?.query!=='string'||input.query.length>200)throw new Error('搜索文字不正确');state.q=input.query.trim();state.page=1;$('search').value=state.q;syncSearchClear();await refresh();return {items:state.items.map(v=>({id:v.id,title:v.title}))};}},{signal:lifecycle.signal});}catch{}
  }
}
start().catch(report);
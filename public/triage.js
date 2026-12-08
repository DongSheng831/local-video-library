import {api} from './api.js';
import {icon,escapeHtml,bytes,duration,toast} from './ui.js';
import {parseTagInput,mergeTags,tagLabel} from './tags.js';
import {computeFrameFeatures,mergeFrameFeatures} from './visual-hash.js';

const PREVIEW_SECONDS=15;
const MODE_KEY='yingku.triage.previewMode';
const MUTE_KEY='yingku.triage.muted';

function readPref(key,fallback){
  try{const val=globalThis.localStorage?.getItem(key);return val===null||val===undefined?fallback:val;}catch{return fallback;}
}
function writePref(key,val){
  try{globalThis.localStorage?.setItem(key,String(val));}catch{}
}

function digitFromEvent(e){
  const codeMatch=/^Digit([0-9])$/.exec(e.code||'');
  if(codeMatch)return Number(codeMatch[1]);
  const keyMatch=/^([0-9])$/.exec(e.key||'');
  if(keyMatch)return Number(keyMatch[1]);
  return null;
}

export function setupTriage({getGroups,getTags=()=>{},getCurrentFilter=()=>({}),refresh,confirmAction}={}){
  const $=id=>document.getElementById(id);
  const dialog=$('triage-dialog');
  let activeTab='rapid';
  let groups=[];
  let queue=[];
  let cursor=0;
  let processed=0;
  let previewMode=readPref(MODE_KEY,'quad')==='single'?'single':'quad';
  let muted=readPref(MUTE_KEY,'0')==='1';
  let stageVideos=[];
  let similarItems=[];
  let similarSelected=new Set();
  let similarReq=0;
  let queueReq=0;
  let clusterReq=0;
  let undoStack=[];
  let busy=false;
  let dirty=false;
  let scanPolling=null;
  let browserScanCancelled=false;
  let clusterState={clusters:[],scope:'ungrouped',preset:'standard'};
  let osdTimer=null;

  function getOsd(){
    let el=$('triage-osd');
    if(!el){
      const stage=$('triage-stage');
      const parent=stage?.parentElement||stage?.parentNode;
      if(parent&&typeof document.createElement==='function'){
        el=document.createElement('div');
        el.id='triage-osd';
        el.className='triage-osd';
        el.setAttribute?.('aria-hidden','true');
        parent.append?.(el);
      }
    }
    return el||null;
  }

  function showOsd(text){
    const el=getOsd();
    if(!el||!text)return;
    el.textContent=text;
    el.classList?.add?.('show');
    clearTimeout(osdTimer);
    osdTimer=setTimeout(()=>{el.classList?.remove?.('show');},950);
    osdTimer?.unref?.();
  }

  function clearOsd(){
    clearTimeout(osdTimer);
    osdTimer=null;
    $('triage-osd')?.classList?.remove?.('show');
  }

  function restoreTriageFocus(fromEl){
    fromEl?.blur?.();
    if(dialog&&typeof dialog.focus==='function'){
      if(dialog.getAttribute?.('tabindex')===null&&typeof dialog.setAttribute==='function'){
        dialog.setAttribute('tabindex','-1');
      }
      try{dialog.focus({preventScroll:true});}catch{dialog.focus();}
    }
  }

  function clearStageMedia(){
    for(const video of stageVideos){
      video.onloadedmetadata=video.onseeked=video.ontimeupdate=video.onended=video.onerror=null;
      try{video.pause();}catch{}
      video.removeAttribute?.('src');
      try{video.load?.();}catch{}
    }
    stageVideos=[];
    const stage=$('triage-stage');
    if(stage)stage.replaceChildren();
  }

  function stopPolling(){
    if(scanPolling){clearTimeout(scanPolling);scanPolling=null;}
  }

  function currentVideo(){
    return queue[cursor]||null;
  }

  function groupNameOf(groupId){
    if(!groupId)return '未分组';
    return groups.find(g=>g.id===groupId)?.name||'未分组';
  }

  function groupOptionsHtml(){
    return '<option value="">未分组</option>'+groups.map(g=>`<option value="${escapeHtml(g.id)}">${escapeHtml(g.name)}</option>`).join('');
  }

  function renderTopState(){
    const badge=$('triage-progress-badge');
    if(badge){
      if(queue.length){
        badge.textContent=`第 ${cursor+1} / ${queue.length} 个 · 本轮已整理 ${processed} 个`;
      }else{
        badge.textContent=`待处理 0 · 本轮已整理 ${processed} 个`;
      }
    }
    const undoBtn=$('triage-undo');
    if(undoBtn)undoBtn.disabled=busy||undoStack.length===0;
    const quadBtn=$('triage-mode-quad'),singleBtn=$('triage-mode-single');
    if(quadBtn)quadBtn.setAttribute('aria-pressed',String(previewMode==='quad'));
    if(singleBtn)singleBtn.setAttribute('aria-pressed',String(previewMode==='single'));
    const muteBtn=$('triage-mute');
    if(muteBtn){
      muteBtn.setAttribute('aria-pressed',String(muted));
      muteBtn.textContent=muted?'已静音':'有声';
    }
  }

  function renderGroupHotkeys(){
    const wrap=$('triage-groups');
    if(!wrap)return;
    const buttons=groups.map((g,idx)=>{
      const keyHint=idx<9?`<kbd>${idx+1}</kbd>`:'';
      return `<button type="button" class="triage-group-btn" data-triage-group="${escapeHtml(g.id)}" data-hotkey="${idx<9?idx+1:''}">${keyHint}<span class="triage-group-name">${escapeHtml(g.name)}</span><span class="triage-group-count">${g.count??0}</span></button>`;
    });
    buttons.push(`<button type="button" class="triage-group-btn triage-group-ungroup" data-triage-group=""><kbd>0</kbd><span class="triage-group-name">设为未分组</span></button>`);
    wrap.innerHTML=buttons.join('');
    const simSelect=$('triage-similar-group');
    if(simSelect){
      const prev=simSelect.value;
      simSelect.innerHTML=groupOptionsHtml();
      simSelect.value=groups.some(g=>g.id===prev)?prev:(groups[0]?.id||'');
    }
  }

  function renderTagPanel(v){
    const chips=$('triage-tag-chips'),suggestions=$('triage-tag-suggestions');
    if(!v){
      if(chips)chips.replaceChildren();
      if(suggestions)suggestions.replaceChildren();
      return;
    }
    const currentTags=Array.isArray(v.tags)?v.tags:[];
    if(chips){
      chips.innerHTML=currentTags.length
        ?currentTags.map(t=>`<span class="tag-chip">${escapeHtml(t)}<button type="button" class="tag-chip-remove" data-triage-remove-tag="${escapeHtml(t)}" aria-label="移除标签 ${escapeHtml(t)}">${icon('close')}</button></span>`).join('')
        :'<span class="tag-chips-empty">暂无标签</span>';
    }
    if(suggestions){
      const chosen=new Set(currentTags.map(t=>String(t).toLowerCase()));
      const allTags=Array.isArray(getTags())?getTags():[];
      const rest=allTags.filter(entry=>entry?.tag&&!chosen.has(entry.tag.toLowerCase())).slice(0,24);
      suggestions.innerHTML=rest.map(entry=>`<button type="button" class="tag-suggestion" data-triage-add-tag="${escapeHtml(entry.tag)}">＋ ${escapeHtml(tagLabel(entry))}</button>`).join('');
      suggestions.classList.toggle('hidden',rest.length===0);
    }
  }

  function showStageFallback(v,message){
    clearStageMedia();
    const stage=$('triage-stage');
    if(!stage)return;
    const poster=v.coverType?`<img class="triage-fallback-img" src="/covers/${v.id}?v=${v.coverVersion}" alt="${escapeHtml(v.title)}">`:`<div class="placeholder-cover">${icon('film')}</div>`;
    stage.innerHTML=`<div class="triage-stage-fallback">${poster}<span class="triage-stage-note">${escapeHtml(message)}</span></div>`;
  }

  function renderStage(v){
    clearStageMedia();
    const stage=$('triage-stage');
    if(!stage||!v)return;
    if(v.missing){
      showStageFallback(v,'本地视频文件缺失，仅展示封面');
      return;
    }
    const src=`/media/${v.id}`;
    if(previewMode==='single'){
      const video=document.createElement('video');
      video.className='triage-single-video';
      video.controls=true;
      video.playsInline=true;
      video.loop=true;
      video.muted=muted;
      video.preload='metadata';
      if(v.coverType)video.poster=`/covers/${v.id}?v=${v.coverVersion}`;
      video.onerror=()=>showStageFallback(v,'当前浏览器无法解码该视频，仍可依据封面与资料进行分类');
      video.onloadedmetadata=()=>{
        video.play().catch(()=>{
          if(!video.muted){
            video.muted=true;
            video.play().catch(()=>{});
          }
        });
      };
      video.src=src;
      stage.append(video);
      stageVideos=[video];
      return;
    }

    const grid=document.createElement('div');
    grid.className='triage-quad-grid';
    let failures=0;
    const videos=[];
    for(let i=0;i<4;i++){
      const tile=document.createElement('video');
      tile.muted=true;
      tile.defaultMuted=true;
      tile.playsInline=true;
      tile.preload='metadata';
      let start=0,end=PREVIEW_SECONDS;
      const play=()=>{
        if(!stageVideos.includes(tile))return;
        tile.play().catch(()=>{});
      };
      tile.onloadedmetadata=()=>{
        if(!stageVideos.includes(tile))return;
        if(!Number.isFinite(tile.duration)||tile.duration<=0){failures++;if(failures>=4)showStageFallback(v,'当前浏览器无法解码预览');return;}
        const len=Math.min(PREVIEW_SECONDS,tile.duration);
        start=tile.duration>PREVIEW_SECONDS?(tile.duration-PREVIEW_SECONDS)*i/3:0;
        end=start+len;
        if(start>0)tile.currentTime=start;else play();
      };
      tile.onseeked=play;
      tile.ontimeupdate=()=>{if(stageVideos.includes(tile)&&tile.currentTime>=end)tile.currentTime=start;};
      tile.onended=()=>{if(stageVideos.includes(tile)){tile.currentTime=start;if(start===0)play();}};
      tile.onerror=()=>{failures++;if(failures>=4)showStageFallback(v,'当前浏览器无法解码该视频，仍可依据封面与资料进行分类');};
      tile.src=src;
      grid.append(tile);
      videos.push(tile);
    }
    stage.append(grid);
    stageVideos=videos;
  }

  function renderSimilarStrip(){
    const strip=$('triage-similar-strip'),list=$('triage-similar-list'),title=$('triage-similar-title');
    if(!strip||!list)return;
    if(!similarItems.length){
      strip.classList.add('hidden');
      list.replaceChildren();
      return;
    }
    strip.classList.remove('hidden');
    if(title)title.textContent=`发现 ${similarItems.length} 个相似同系列视频（已选 ${similarSelected.size} 个）`;
    list.innerHTML=similarItems.map(item=>`
      <label class="triage-sim-card${similarSelected.has(item.id)?' is-checked':''}" data-sim-id="${item.id}">
        <input type="checkbox" data-sim-check="${item.id}" ${similarSelected.has(item.id)?'checked':''}>
        <div class="triage-sim-thumb">${item.coverType?`<img src="/covers/${item.id}?v=${item.coverVersion}" alt="" loading="lazy">`:icon('film')}<span class="triage-sim-score">${item.score}%</span></div>
        <div class="triage-sim-info"><span class="triage-sim-name" title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</span><small>${escapeHtml(item.reason||'画面相似')} · ${duration(item.duration)}</small></div>
      </label>`).join('');
  }

  async function loadSimilarFor(v){
    const reqId=++similarReq;
    similarItems=[];
    similarSelected.clear();
    renderSimilarStrip();
    if(!v||!v.hasFingerprint)return;
    try{
      const scope=$('triage-scope')?.value==='all'?'all':'ungrouped';
      const preset=$('triage-cluster-preset')?.value||'standard';
      const res=await api(`/api/triage/similar/${v.id}?scope=${scope}&preset=${preset}&limit=16`);
      if(reqId!==similarReq||currentVideo()?.id!==v.id)return;
      similarItems=Array.isArray(res.items)?res.items:[];
      similarSelected=new Set(similarItems.map(x=>x.id));
      renderSimilarStrip();
    }catch{}
  }

  function renderCurrent(){
    const v=currentVideo();
    const empty=!v;
    $('triage-rapid-body')?.classList?.toggle('hidden',empty);
    $('triage-rapid-empty')?.classList?.toggle('hidden',!empty);
    if(empty){
      clearStageMedia();
      similarItems=[];
      similarSelected.clear();
      renderSimilarStrip();
      renderTagPanel(null);
      renderTopState();
      return;
    }
    $('triage-title').textContent=v.title||v.originalName;
    $('triage-meta').textContent=`${duration(v.duration)} · ${bytes(v.size)} · ${v.originalName}`;
    $('triage-current-group').textContent=groupNameOf(v.groupId);
    const favBtn=$('triage-favorite');
    if(favBtn){
      favBtn.classList.toggle('is-favorite',Boolean(v.favorite));
      favBtn.setAttribute('aria-pressed',String(Boolean(v.favorite)));
    }
    $('triage-prev').disabled=cursor<=0;
    $('triage-skip').disabled=cursor>=queue.length-1;
    renderStage(v);
    renderTagPanel(v);
    renderTopState();
    void loadSimilarFor(v);
  }

  async function loadQueue({ids=null,keepOrder=false}={}){
    const reqId=++queueReq;
    const scope=$('triage-scope')?.value||'ungrouped';
    const sort=$('triage-sort')?.value||'newest';
    const params=new URLSearchParams({scope,sort});
    if(ids?.length)params.set('ids',ids.join(','));
    else if(scope==='current'){
      const f=getCurrentFilter()||{};
      if(f.view)params.set('view',f.view);
      if(f.group)params.set('group',f.group);
      if(f.q)params.set('q',f.q);
      if(f.tag)params.set('tag',f.tag);
      if(f.orientation)params.set('orientation',f.orientation);
    }
    const [lib,qRes]=await Promise.all([api('/api/library'),api(`/api/triage/queue?${params}`)]);
    if(reqId!==queueReq)return;
    groups=Array.isArray(lib?.groups)?lib.groups:getGroups()||[];
    queue=Array.isArray(qRes?.items)?qRes.items:[];
    if(!keepOrder)cursor=0;
    renderGroupHotkeys();
    renderCurrent();
  }

  async function assignVideos(ids,groupId,{fromCluster=false}={}){
    if(busy||!ids.length)return;
    busy=true;
    renderTopState();
    try{
      const snapshotItems=queue.filter(item=>ids.includes(item.id)).map(item=>({...item}));
      const restoreIndex=cursor;
      const res=await api('/api/triage/assign','POST',{ids,groupId:groupId||null});
      dirty=true;
      processed+=res.updated;
      undoStack.push({kind:'assign',entries:res.previous,snapshotItems,restoreIndex,targetGroupId:groupId||null});
      if(undoStack.length>30)undoStack.shift();

      const lib=await api('/api/library');
      groups=Array.isArray(lib?.groups)?lib.groups:groups;
      renderGroupHotkeys();

      const targetName=groupNameOf(groupId);
      toast(ids.length>1?`已将 ${ids.length} 个视频归入「${targetName}」`:`已归入「${targetName}」`);

      if(!fromCluster){
        showOsd(groupId?(ids.length>1?`已归入：${targetName}（${ids.length} 个）`:`已归入：${targetName}`):'已设为未分组');
        const scope=$('triage-scope')?.value||'ungrouped';
        const idSet=new Set(ids);
        if(scope==='ungrouped'&&groupId){
          queue=queue.filter(item=>!idSet.has(item.id));
          if(cursor>=queue.length)cursor=Math.max(0,queue.length-1);
        }else{
          for(const item of queue)if(idSet.has(item.id))item.groupId=groupId||null;
          if(cursor<queue.length-1)cursor++;
        }
        renderCurrent();
        showOsd('已撤销');
      }else{
        await loadClusters();
      }
    }catch(e){
      toast(e.message,true);
    }finally{
      busy=false;
      renderTopState();
    }
  }

  async function undoLast(){
    if(busy||!undoStack.length)return;
    const action=undoStack.pop();
    busy=true;
    renderTopState();
    try{
      const res=await api('/api/triage/restore','POST',{entries:action.entries});
      dirty=true;
      const lib=await api('/api/library');
      groups=Array.isArray(lib?.groups)?lib.groups:groups;
      renderGroupHotkeys();

      const scope=$('triage-scope')?.value||'ungrouped';
      const restoredById=new Map(action.entries.map(e=>[e.id,e]));
      if(activeTab==='rapid'){
        if(scope==='ungrouped'){
          const toInsert=(action.snapshotItems||[])
            .filter(item=>{
              const prev=restoredById.get(item.id);
              return prev&&prev.groupId===null&&!queue.some(q=>q.id===item.id);
            })
            .map(item=>({...item,...restoredById.get(item.id)}));
          if(toInsert.length){
            const insertAt=Math.max(0,Math.min(action.restoreIndex??0,queue.length));
            queue.splice(insertAt,0,...toInsert);
            cursor=insertAt;
          }
        }else{
          for(const item of queue){
            const prev=restoredById.get(item.id);
            if(prev)Object.assign(item,prev);
          }
          if(action.restoreIndex!==undefined&&action.restoreIndex<queue.length)cursor=action.restoreIndex;
        }
        renderCurrent();
        showOsd('已撤销');
      }else{
        await loadClusters();
      }
      toast(res.skipped?`已撤销 ${res.restored} 个，跳过 ${res.skipped} 个`:`已撤销上一次操作（${res.restored} 个视频）`);
    }catch(e){
      undoStack.push(action);
      toast(e.message,true);
    }finally{
      busy=false;
      renderTopState();
    }
  }

  async function saveCurrentTags(v,nextTags){
    busy=true;
    try{
      const prevTags=[...v.tags];
      await api(`/api/videos/${v.id}`,'PATCH',{tags:nextTags});
      v.tags=nextTags;
      dirty=true;
      undoStack.push({kind:'tags',entries:[{id:v.id,tags:prevTags}],snapshotItems:[{...v}],restoreIndex:cursor});
      renderTagPanel(v);
      renderTopState();
      return true;
    }catch(e){
      toast(e.message,true);
      return false;
    }finally{busy=false;renderTopState();}
  }

  async function addTagsToCurrent(rawInput){
    const v=currentVideo();if(!v||busy)return;
    const incoming=parseTagInput(rawInput);
    if(!incoming.length)return;
    const nextTags=mergeTags(v.tags,incoming);
    if(nextTags.length===v.tags.length){toast('标签已存在');return;}
    if(nextTags.length>50){toast('标签最多 50 个',true);return;}
    if(await saveCurrentTags(v,nextTags)){
      const tagInput=$('triage-tag-input');
      if(tagInput)tagInput.value='';
      showOsd(`已加标签：${incoming.join('、')}`);
      restoreTriageFocus(tagInput);
    }
  }

  async function removeTagFromCurrent(tag){
    const v=currentVideo();if(!v||busy)return;
    const nextTags=v.tags.filter(t=>t.toLowerCase()!==tag.toLowerCase());
    if(nextTags.length===v.tags.length)return;
    if(await saveCurrentTags(v,nextTags)){
      showOsd(`已移除标签：${tag}`);
      restoreTriageFocus();
    }
  }

  async function toggleFavoriteCurrent(){
    const v=currentVideo();if(!v||busy)return;
    try{
      const res=await api(`/api/videos/${v.id}`,'PATCH',{favorite:!v.favorite});
      v.favorite=Boolean(res.favorite);
      dirty=true;
      renderCurrent();
      showOsd(v.favorite?'已收藏':'已取消收藏');
    }catch(e){toast(e.message,true);}
  }

  async function deleteCurrent(){
    const v=currentVideo();if(!v||busy)return;
    if(confirmAction&&!await confirmAction('删除这个视频？',`确认后将永久删除映库中的“${v.title}”和封面。原文件不受影响。`))return;
    busy=true;
    try{
      await api(`/api/videos/${v.id}`,'DELETE');
      dirty=true;
      queue.splice(cursor,1);
      if(cursor>=queue.length)cursor=Math.max(0,queue.length-1);
      toast('库内视频已删除');
      showOsd('已删除');
      renderCurrent();
    }catch(e){toast(e.message,true);}finally{busy=false;renderTopState();}
  }

  function renderScanStatus(status){
    const textEl=$('triage-scan-status');
    const prog=$('triage-scan-progress');
    const startBtn=$('triage-scan-start');
    const cancelBtn=$('triage-scan-cancel');
    const running=Boolean(status?.job?.running);
    if(textEl){
      if(running){
        textEl.textContent=`正在抽取视频指纹 ${status.job.done} / ${status.job.total}…`;
      }else{
        textEl.textContent=`已建立指纹 ${status.indexed} / ${status.total} 个${status.pending?`（待扫描 ${status.pending} 个）`:' · 已全部就绪'}`;
      }
    }
    if(prog){
      prog.hidden=!running;
      prog.classList.toggle('hidden',!running);
      if(running&&status.job.total>0)prog.value=Math.round(status.job.done/status.job.total*100);
    }
    if(startBtn)startBtn.disabled=running;
    if(cancelBtn){cancelBtn.hidden=!running;cancelBtn.classList.toggle('hidden',!running);}
  }

  async function loadClusters(){
    const reqId=++clusterReq;
    const scope=$('triage-cluster-scope')?.value||'ungrouped';
    const preset=$('triage-cluster-preset')?.value||'standard';
    const [status,res]=await Promise.all([
      api(`/api/triage/status?scope=${scope}`),
      api(`/api/triage/clusters?scope=${scope}&preset=${preset}`)
    ]);
    if(reqId!==clusterReq)return;
    clusterState={clusters:res.clusters||[],scope,preset};
    renderScanStatus(status);
    const msg=$('triage-cluster-message'),list=$('triage-cluster-list');
    if(msg){
      if(res.indexed===0){
        msg.textContent='尚未建立视觉指纹。点击“扫描相似指纹”后即可自动把同场景、同系列的视频聚成一簇（纯本地数学计算，不走 AI）。';
      }else if(res.clusters.length===0){
        msg.textContent=`已扫描 ${res.indexed} 个视频，在当前“${preset==='strict'?'严格':preset==='loose'?'宽松':'标准'}”挡位下未发现明显相似视频组。可尝试切换为“宽松”挡位。`;
      }else{
        msg.textContent=`共发现 ${res.clusterCount} 组相似视频（涵盖 ${res.clusteredCount} 个视频，另有 ${res.unclusteredCount} 个独立视频未成组）。`;
      }
    }
    if(list){
      list.innerHTML=res.clusters.map(c=>`
        <article class="triage-cluster-card" data-cluster-id="${c.id}">
          <div class="triage-cluster-head">
            <div>
              <strong>相似组 · ${c.count} 个视频</strong>
              <span class="muted">平均相似度 ${c.avgScore}%</span>
            </div>
            <div class="triage-cluster-actions">
              <button type="button" class="text-button" data-cluster-toggle="${c.id}">全选/取消</button>
              <select data-cluster-group="${c.id}" aria-label="目标分组">${groupOptionsHtml()}</select>
              <button type="button" class="button primary" data-cluster-apply="${c.id}">整簇归入</button>
              <input type="text" class="triage-cluster-tag-input" data-cluster-tag-input="${c.id}" placeholder="整簇标签，逗号分隔">
              <button type="button" class="button secondary" data-cluster-tag-apply="${c.id}">打标签</button>
              <button type="button" class="button secondary" data-cluster-review="${c.id}">逐条核对</button>
            </div>
          </div>
          <div class="triage-cluster-grid">
            ${c.members.map(m=>`
              <label class="triage-cluster-item">
                <input type="checkbox" data-cluster-member="${c.id}" value="${m.id}" checked>
                <div class="triage-cluster-thumb">${m.coverType?`<img src="/covers/${m.id}?v=${m.coverVersion}" alt="" loading="lazy">`:icon('film')}<span class="triage-sim-score">${m.isSeed?'代表':`${m.similarity}%`}</span></div>
                <div class="triage-cluster-meta"><span title="${escapeHtml(m.title)}">${escapeHtml(m.title)}</span><small>${escapeHtml(groupNameOf(m.groupId))} · ${duration(m.duration)}</small></div>
              </label>`).join('')}
          </div>
        </article>`).join('');
    }
  }

  async function hashImageInBrowser(id){
    return new Promise((resolve,reject)=>{
      const img=new Image();
      img.onload=()=>{
        try{
          const canvas=document.createElement('canvas');
          canvas.width=16;canvas.height=16;
          const ctx=canvas.getContext('2d');
          ctx.drawImage(img,0,0,16,16);
          const {data}=ctx.getImageData(0,0,16,16);
          const feat=computeFrameFeatures(data,4);
          const merged=mergeFrameFeatures([feat]);
          resolve({videoId:id,...merged});
        }catch(err){reject(err);}
      };
      img.onerror=()=>reject(new Error('封面加载失败'));
      img.src=`/covers/${id}`;
    });
  }

  async function runScan(scope){
    stopPolling();
    browserScanCancelled=false;
    try{
      const res=await api('/api/triage/scan','POST',{scope});
      if(res.mode==='browser-cover'){
        const ids=res.pendingIds||[];
        if(!ids.length){
          toast('没有可扫描的新封面');
          await loadClusters();
          return;
        }
        const prog=$('triage-scan-progress'),cancelBtn=$('triage-scan-cancel'),statusEl=$('triage-scan-status');
        if(prog){prog.hidden=false;prog.classList.remove('hidden');prog.value=0;}
        if(cancelBtn){cancelBtn.hidden=false;cancelBtn.classList.remove('hidden');}
        let batch=[],done=0,saved=0;
        for(const id of ids){
          if(browserScanCancelled||!dialog.open)break;
          try{batch.push(await hashImageInBrowser(id));}catch{}
          done++;
          if(statusEl)statusEl.textContent=`正在本地计算封面指纹 ${done} / ${ids.length}…`;
          if(prog)prog.value=Math.round(done/ids.length*100);
          if(batch.length>=25){
            const out=await api('/api/triage/fingerprints','POST',{items:batch});
            saved+=out.saved||0;batch=[];
          }
        }
        if(batch.length>0&&!browserScanCancelled){
          const out=await api('/api/triage/fingerprints','POST',{items:batch});
          saved+=out.saved||0;
        }
        if(prog){prog.hidden=true;prog.classList.add('hidden');}
        if(cancelBtn){cancelBtn.hidden=true;cancelBtn.classList.add('hidden');}
        toast(browserScanCancelled?'已取消指纹扫描':`封面指纹扫描完成（${saved} 个）`);
        await loadClusters();
        if(activeTab==='rapid')await loadQueue({keepOrder:true});
        return;
      }

      renderScanStatus(res);
      if(res.job?.running){
        const poll=async()=>{
          if(!dialog.open)return;
          const st=await api(`/api/triage/status?scope=${scope}`);
          renderScanStatus(st);
          if(st.job?.running){
            scanPolling=setTimeout(()=>{poll().catch(()=>{});},500);
          }else{
            toast('相似指纹扫描完成');
            await loadClusters();
            if(activeTab==='rapid')await loadQueue({keepOrder:true});
          }
        };
        scanPolling=setTimeout(()=>{poll().catch(()=>{});},500);
      }else{
        toast('当前范围视频指纹均已最新');
        await loadClusters();
        if(activeTab==='rapid')await loadQueue({keepOrder:true});
      }
    }catch(e){toast(e.message,true);}
  }

  function switchTab(tab){
    activeTab=tab;
    const rapid=tab==='rapid';
    $('triage-tab-rapid')?.setAttribute('aria-selected',String(rapid));
    $('triage-tab-clusters')?.setAttribute('aria-selected',String(!rapid));
    $('triage-panel-rapid')?.classList?.toggle('hidden',!rapid);
    $('triage-panel-clusters')?.classList?.toggle('hidden',rapid);
    if(!rapid){
      clearStageMedia();
      void loadClusters();
    }else{
      renderCurrent();
    }
  }

  function stepQueue(delta){
    const next=cursor+delta;
    if(next<0||next>=queue.length)return;
    cursor=next;
    renderCurrent();
    showOsd(delta>0?'已跳过':'上一条');
  }

  function setPreviewMode(mode){
    previewMode=mode;
    writePref(MODE_KEY,mode);
    renderTopState();
    if(currentVideo())renderStage(currentVideo());
    showOsd(mode==='quad'?'2×2 四格':'单画面');
  }

  $('triage-tab-rapid').onclick=()=>switchTab('rapid');
  $('triage-tab-clusters').onclick=()=>switchTab('clusters');
  $('triage-scope').onchange=()=>{cursor=0;void loadQueue();};
  $('triage-sort').onchange=()=>{cursor=0;void loadQueue();};
  $('triage-cluster-scope').onchange=()=>void loadClusters();
  $('triage-cluster-preset').onchange=()=>{
    void loadClusters();
    if(currentVideo())void loadSimilarFor(currentVideo());
  };
  $('triage-mode-quad').onclick=()=>setPreviewMode('quad');
  $('triage-mode-single').onclick=()=>setPreviewMode('single');
  $('triage-mute').onclick=()=>{
    muted=!muted;writePref(MUTE_KEY,muted?'1':'0');
    for(const v of stageVideos)if(previewMode==='single')v.muted=muted;
    renderTopState();
    showOsd(muted?'已静音':'有声');
  };
  $('triage-quick-scan').onclick=()=>void runScan($('triage-scope')?.value==='all'?'all':'ungrouped');
  $('triage-scan-start').onclick=()=>void runScan($('triage-cluster-scope')?.value||'ungrouped');
  $('triage-scan-cancel').onclick=()=>{
    browserScanCancelled=true;
    stopPolling();
    void api('/api/triage/scan/cancel','POST',{}).then(()=>loadClusters()).catch(()=>{});
  };
  $('triage-undo').onclick=()=>void undoLast();
  $('triage-prev').onclick=()=>stepQueue(-1);
  $('triage-skip').onclick=()=>stepQueue(1);
  $('triage-favorite').onclick=()=>void toggleFavoriteCurrent();
  $('triage-delete').onclick=()=>void deleteCurrent();
  $('triage-empty-reload').onclick=()=>void loadQueue();
  $('triage-empty-all').onclick=()=>{$('triage-scope').value='all';void loadQueue();};

  $('triage-groups').onclick=e=>{
    const btn=e.target.closest?.('[data-triage-group]');
    if(!btn)return;
    const v=currentVideo();if(!v)return;
    const target=btn.dataset.triageGroup||null;
    const ids=(e.shiftKey&&target&&similarSelected.size>0)?[...new Set([v.id,...similarSelected])]:[v.id];
    void assignVideos(ids,target).then(()=>restoreTriageFocus());
  };

  $('triage-new-group-form').onsubmit=async e=>{
    e.preventDefault();
    const input=$('triage-new-group-name');
    const name=input?.value?.trim()||'';
    if(!name)return;
    try{
      const created=await api('/api/groups','POST',{name});
      dirty=true;
      input.value='';
      groups=[...groups,created];
      renderGroupHotkeys();
      toast(`已创建分组「${created.name}」`);
      showOsd(`已新建分组：${created.name}`);
      restoreTriageFocus(input);
    }catch(err){toast(err.message,true);}
  };

  $('triage-tag-add').onclick=()=>void addTagsToCurrent($('triage-tag-input')?.value||'');
  $('triage-tag-input').onkeydown=e=>{
    if(e.key==='Enter'){if(e.isComposing||e.keyCode===229)return;e.preventDefault();void addTagsToCurrent($('triage-tag-input')?.value||'');}
  };
  $('triage-tag-chips').onclick=e=>{
    const btn=e.target.closest?.('[data-triage-remove-tag]');
    if(btn)void removeTagFromCurrent(btn.dataset.triageRemoveTag);
  };
  $('triage-tag-suggestions').onclick=e=>{
    const btn=e.target.closest?.('[data-triage-add-tag]');
    if(btn)void addTagsToCurrent(btn.dataset.triageAddTag);
  };

  $('triage-similar-list').onchange=e=>{
    const cb=e.target.closest?.('[data-sim-check]');
    if(!cb)return;
    const id=cb.dataset.simCheck;
    if(cb.checked)similarSelected.add(id);else similarSelected.delete(id);
    cb.closest?.('.triage-sim-card')?.classList?.toggle('is-checked',cb.checked);
    const title=$('triage-similar-title');
    if(title)title.textContent=`发现 ${similarItems.length} 个相似同系列视频（已选 ${similarSelected.size} 个）`;
  };
  $('triage-similar-select-all').onclick=()=>{
    if(!similarItems.length)return;
    if(similarSelected.size===similarItems.length)similarSelected.clear();
    else similarSelected=new Set(similarItems.map(x=>x.id));
    renderSimilarStrip();
  };
  $('triage-similar-assign').onclick=()=>{
    const v=currentVideo();if(!v)return;
    const target=$('triage-similar-group')?.value||null;
    const ids=[...new Set([v.id,...similarSelected])];
    void assignVideos(ids,target);
  };

  $('triage-cluster-list').onclick=async e=>{
    const toggleBtn=e.target.closest?.('[data-cluster-toggle]');
    if(toggleBtn){
      const cid=toggleBtn.dataset.clusterToggle;
      const boxes=[...$('triage-cluster-list').querySelectorAll(`[data-cluster-member="${cid}"]`)];
      const allChecked=boxes.every(b=>b.checked);
      boxes.forEach(b=>{b.checked=!allChecked;});
      return;
    }
    const applyBtn=e.target.closest?.('[data-cluster-apply]');
    if(applyBtn){
      const cid=applyBtn.dataset.clusterApply;
      const ids=[...$('triage-cluster-list').querySelectorAll(`[data-cluster-member="${cid}"]`)].filter(b=>b.checked).map(b=>b.value);
      if(!ids.length){toast('请至少勾选一个视频',true);return;}
      const sel=$('triage-cluster-list').querySelector(`[data-cluster-group="${cid}"]`);
      await assignVideos(ids,sel?.value||null,{fromCluster:true});
      return;
    }
    const tagBtn=e.target.closest?.('[data-cluster-tag-apply]');
    if(tagBtn){
      const cid=tagBtn.dataset.clusterTagApply;
      const ids=[...$('triage-cluster-list').querySelectorAll(`[data-cluster-member="${cid}"]`)].filter(b=>b.checked).map(b=>b.value);
      const input=$('triage-cluster-list').querySelector(`[data-cluster-tag-input="${cid}"]`);
      const tags=parseTagInput(input?.value||'');
      if(!ids.length){toast('请至少勾选一个视频',true);return;}
      if(!tags.length){toast('请输入要添加的标签',true);return;}
      try{
        const res=await api('/api/triage/assign','POST',{ids,addTags:tags});
        dirty=true;
        undoStack.push({kind:'tags',entries:res.previous,snapshotItems:[]});
        if(input)input.value='';
        renderTopState();
        await loadClusters();
        toast(`已为 ${res.updated} 个视频添加标签`);
      }catch(err){toast(err.message,true);}
      return;
    }
    const reviewBtn=e.target.closest?.('[data-cluster-review]');
    if(reviewBtn){
      const cid=reviewBtn.dataset.clusterReview;
      const cluster=clusterState.clusters.find(c=>c.id===cid);
      if(!cluster)return;
      const ids=cluster.members.map(m=>m.id);
      switchTab('rapid');
      await loadQueue({ids});
    }
  };

  dialog.addEventListener('keydown',e=>{
    if(!dialog.open)return;
    const typing=Boolean(e.target?.closest?.('input,textarea,select,[contenteditable="true"]'));
    if(typing){
      if(e.key==='Escape'){e.preventDefault();restoreTriageFocus(e.target);}
      return;
    }
    const digit=digitFromEvent(e);
    if(digit!==null&&!e.ctrlKey&&!e.metaKey&&!e.altKey&&activeTab==='rapid'){
      const v=currentVideo();if(!v)return;
      e.preventDefault();
      if(digit===0){void assignVideos([v.id],null);return;}
      const target=groups[digit-1];
      if(!target){toast(`还没有第 ${digit} 个分组`,true);return;}
      const ids=e.shiftKey&&similarSelected.size>0?[...new Set([v.id,...similarSelected])]:[v.id];
      void assignVideos(ids,target.id);
      return;
    }
    if(e.altKey)return;
    const k=(e.key||'').toLowerCase();
    if(k==='z'&&!e.shiftKey){
      e.preventDefault();
      void undoLast();
      return;
    }
    if(e.ctrlKey||e.metaKey||activeTab!=='rapid')return;
    if(e.key==='ArrowRight'||k==='s'){e.preventDefault();stepQueue(1);return;}
    if(e.key==='ArrowLeft'||k==='a'){e.preventDefault();stepQueue(-1);return;}
    if(k==='v'){e.preventDefault();setPreviewMode(previewMode==='quad'?'single':'quad');return;}
    if(e.key===' '){
      e.preventDefault();
      for(const v of stageVideos){if(v.paused)v.play().catch(()=>{});else v.pause();}
      return;
    }
    if(k==='m'){e.preventDefault();$('triage-mute').click();return;}
    if(k==='f'){e.preventDefault();void toggleFavoriteCurrent();return;}
    if(k==='t'){e.preventDefault();$('triage-tag-input')?.focus?.();return;}
    if(e.key==='Delete'){e.preventDefault();void deleteCurrent();}
  });

  dialog.addEventListener('close',()=>{
    clearStageMedia();
    stopPolling();
    clearOsd();
    browserScanCancelled=true;
    if(dirty){dirty=false;refresh?.().catch(()=>{});}
  });

  return {
    async open({tab='rapid',ids=null}={}){
      processed=0;
      undoStack=[];
      dirty=false;
      clearOsd();
      groups=getGroups()||[];
      renderGroupHotkeys();
      renderTopState();
      dialog.showModal();
      switchTab(tab);
      if(tab==='rapid')await loadQueue({ids});
    },
    close(){
      if(dialog.open)dialog.close();
    }
  };
}

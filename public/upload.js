import { api, authHeaders } from './api.js';
import { bytes, escapeHtml, icon, toast } from './ui.js';

const VIDEO_EXTENSIONS = new Set(['mp4', 'm4v', 'webm', 'mov', 'mkv', 'avi', 'ogv', 'ogg', 'ts', 'flv', 'wmv']);
const FOLDER_MODES = new Set(['first', 'leaf', 'tagsOnly', 'manual']);

export function isFolderVideoName(name = '') {
  const match = /\.([a-z0-9]+)$/i.exec(String(name).trim());
  return Boolean(match && VIDEO_EXTENSIONS.has(match[1].toLowerCase()));
}

function dedupeFolderTags(rawDirs) {
  const seen = new Set();
  const out = [];
  for (const seg of rawDirs) {
    const clean = String(seg || '').trim().slice(0, 40);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 50) break;
  }
  return out;
}

export function parseFolderClassification(relativePath, mode = 'first') {
  const normalized = String(relativePath || '').replace(/\\/g, '/');
  const parts = normalized.split('/').map(s => s.trim()).filter(s => s && s !== '.' && s !== '..');
  if (parts.length <= 1 || mode === 'manual') return { groupName: null, tags: [] };
  const dirs = parts.slice(0, -1);
  if (!dirs.length) return { groupName: null, tags: [] };
  if (mode === 'leaf') {
    return {
      groupName: dirs[dirs.length - 1].slice(0, 100),
      tags: dedupeFolderTags(dirs.slice(0, -1))
    };
  }
  if (mode === 'tagsOnly') {
    return {
      groupName: null,
      tags: dedupeFolderTags(dirs)
    };
  }
  return {
    groupName: dirs[0].slice(0, 100),
    tags: dedupeFolderTags(dirs.slice(1))
  };
}

function attachRelativePath(file, relPath) {
  try {
    Object.defineProperty(file, '_relativePath', { value: relPath, configurable: true });
  } catch {
    file._relativePath = relPath;
  }
  return file;
}

function readAllEntries(reader) {
  return new Promise((resolve, reject) => {
    const all = [];
    const step = () => {
      reader.readEntries(batch => {
        if (!batch.length) { resolve(all); return; }
        all.push(...batch);
        step();
      }, reject);
    };
    step();
  });
}

async function walkEntry(entry, out) {
  if (!entry) return;
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
    attachRelativePath(file, String(entry.fullPath || '').replace(/^\/+/, ''));
    out.push(file);
    return;
  }
  if (entry.isDirectory) {
    const entries = await readAllEntries(entry.createReader());
    for (const child of entries) await walkEntry(child, out);
  }
}

async function collectDroppedFiles(dataTransfer) {
  const items = [...(dataTransfer?.items || [])];
  const entries = items.map(item => typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null).filter(Boolean);
  if (entries.some(e => e.isDirectory)) {
    const files = [];
    for (const entry of entries) await walkEntry(entry, files);
    return { files, fromFolder: true };
  }
  return { files: [...(dataTransfer?.files || [])], fromFolder: false };
}

function event(target,name,timeout=12000) {
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>done(new Error('读取预览超时')),timeout);
    const ok=()=>done(), bad=()=>done(new Error('当前浏览器无法读取这个视频'));
    function done(error){clearTimeout(timer);target.removeEventListener(name,ok);target.removeEventListener('error',bad);error?reject(error):resolve();}
    target.addEventListener(name,ok,{once:true});target.addEventListener('error',bad,{once:true});
  });
}
function frameCanvas(video){
  const width=Number(video.videoWidth),height=Number(video.videoHeight);
  if(video.readyState<2||video.seeking||!Number.isFinite(width)||!Number.isFinite(height)||width<=0||height<=0)throw new Error('视频画面尚未就绪，请加载或暂停到目标画面后重试');
  const scale=Math.min(1,640/width,1280/height),canvas=document.createElement('canvas');
  canvas.width=Math.max(1,Math.round(width*scale));canvas.height=Math.max(1,Math.round(height*scale));
  const context=canvas.getContext('2d');if(!context)throw new Error('当前浏览器无法生成封面');
  context.drawImage(video,0,0,canvas.width,canvas.height);return canvas;
}
function usableFrame(canvas){
  const sample=document.createElement('canvas');sample.width=96;sample.height=54;
  const context=sample.getContext('2d',{willReadFrequently:true});if(!context)throw new Error('当前浏览器无法检查封面画面');
  context.drawImage(canvas,0,0,96,54);const pixels=context.getImageData(0,0,96,54).data;
  let visible=0;for(let i=0;i<pixels.length;i+=4)if(.2126*pixels[i]+.7152*pixels[i+1]+.0722*pixels[i+2]>=12)visible++;
  // 保留带少量亮部的暗场；这只是候选判断，不代表视频损坏或整段全黑。
  return visible/(pixels.length/4)>=.002;
}
function encodeFrame(canvas,timeout=3000){
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('生成封面超时，请重试')),timeout);
    try{canvas.toBlob(blob=>{clearTimeout(timer);blob?resolve(blob):reject(new Error('无法生成封面'));},'image/jpeg',.86);}catch(error){clearTimeout(timer);reject(error);}
  });
}
// 手动选择忠实保留当前画面，包括用户有意选择的暗帧。
export async function captureVideoFrame(video){
  const canvas=frameCanvas(video),width=video.videoWidth,height=video.videoHeight;
  return {cover:await encodeFrame(canvas),width,height};
}
function timeLeft(deadline,limit=4000){
  const remaining=deadline-Date.now();if(remaining<=0)throw new Error('读取预览超时，可手动从视频选择封面');return Math.min(remaining,limit);
}
async function settleFrame(video,deadline){
  if(video.readyState<2)await event(video,'loadeddata',timeLeft(deadline));
  if(typeof requestAnimationFrame!=='function')return;
  await new Promise(resolve=>{
    let first,second;const done=()=>{clearTimeout(timer);if(typeof cancelAnimationFrame==='function'){cancelAnimationFrame(first);cancelAnimationFrame(second);}resolve();};
    const timer=setTimeout(done,timeLeft(deadline,200));first=requestAnimationFrame(()=>{second=requestAnimationFrame(done);});
  });
}
export async function extractPreview(file,{timeoutMs=18000}={}) {
  const video=document.createElement('video');video.muted=true;video.playsInline=true;video.preload='auto';
  const ownsUrl=typeof file!=='string',url=ownsUrl?URL.createObjectURL(file):file;
  try {
    const deadline=Date.now()+timeoutMs,loaded=event(video,'loadedmetadata',timeLeft(deadline,8000));video.src=url;await loaded;
    const length=Number.isFinite(video.duration)?video.duration:0;
    const times=length>.3?[Math.min(length*.15,3),length*.35,length*.55,length*.75,length*.9,Math.max(0,length-.05)]:[0];
    for(const time of [...new Set(times)]){
      if(Math.abs((Number(video.currentTime)||0)-time)>.001){const seeked=event(video,'seeked',timeLeft(deadline,2500));video.currentTime=time;await seeked;}
      await settleFrame(video,deadline);const canvas=frameCanvas(video);
      if(usableFrame(canvas))return {duration:length,cover:await encodeFrame(canvas,timeLeft(deadline,3000)),width:video.videoWidth,height:video.videoHeight};
    }
    return {duration:length,width:video.videoWidth,height:video.videoHeight,cover:null,warning:'抽样画面较暗，未找到可用封面；可在编辑资料中手动从视频选一帧，或上传封面图片'};
  } finally {video.pause?.();video.removeAttribute('src');video.load();if(ownsUrl)URL.revokeObjectURL(url);}
}
export function setupUploads({currentGroup,refresh,retryDelayMs,openVideo}) {
  const list=document.getElementById('upload-list'),input=document.getElementById('file-input'),folderInput=document.getElementById('folder-input'),dialog=document.getElementById('upload-dialog');
  const jobs=[];let active=0,metadataChain=Promise.resolve(),refreshTimer;
  const notify=()=>{clearTimeout(refreshTimer);refreshTimer=setTimeout(()=>refresh().catch(e=>toast(e.message,true)),80);};
  const jobName=job=>job.name??job.file?.name??'';
  const jobSize=job=>job.size??job.file?.size??0;
  function releaseJobFile(job){job.file=null;job.uploadBody=null;}
  function fmtDuration(sec){
    if(!Number.isFinite(sec)||sec<=0)return '';
    const s=Math.round(sec),h=Math.floor(s/3600),m=Math.floor((s%3600)/60),r=s%60;
    return h?`${h}:${String(m).padStart(2,'0')}:${String(r).padStart(2,'0')}`:`${m}:${String(r).padStart(2,'0')}`;
  }
  const fmtRes=(w,h)=>(w>0&&h>0?`${w}×${h}`:'');
  const fmtBitrate=(sz,dur)=>(sz>0&&dur>0?`${((sz*8)/dur/1e6).toFixed(1)} Mbps`:'');
  const buildSpecs=({size,duration,width,height,groupName,bitrate})=>[
    size>0?bytes(size):'',
    fmtRes(width,height),
    fmtDuration(duration),
    bitrate?fmtBitrate(size,duration):'',
    groupName||''
  ].filter(Boolean).join(' · ');
  const thumbMarkup=({id,coverType,coverVersion,hasCover})=>{
    if(!id)return `<div class="upload-dup-thumb-empty">${icon('film')}</div>`;
    if(hasCover||coverType)return `<img src="/covers/${encodeURIComponent(id)}?v=${coverVersion||0}" alt="" loading="lazy">`;
    return `<video muted playsinline preload="metadata" src="/media/${encodeURIComponent(id)}#t=0.5" aria-hidden="true"></video>`;
  };
  function activeMatch(job){
    const matches=job?.similarDuplicates;
    if(!Array.isArray(matches)||!matches.length)return null;
    const idx=Math.max(0,Math.min(job.selectedDupIndex||0,matches.length-1));
    return {match:matches[idx],idx,total:matches.length};
  }
  function renderDupNotice(job){
    if(job.duplicateResolved==='deleted-new')return '<div class="upload-dup-notice is-resolved">已删除刚上传的重复视频，保留库内原视频</div>';
    if(job.duplicateResolved==='deleted-old')return '<div class="upload-dup-notice is-resolved">已删除库内旧视频，保留刚上传的视频</div>';
    if(job.duplicateResolved==='kept')return '<div class="upload-dup-notice is-resolved">已确认保留两者</div>';
    const matches=job.similarDuplicates;
    if(!Array.isArray(matches)||!matches.length)return '';
    const picked=activeMatch(job);
    if(!picked)return '';
    const {match:m,idx,total}=picked;
    const dur=fmtDuration(m.duration);
    const extra=total>1?`（另有 ${total-1} 个相似视频）`:'';
    const picks=total>1?`<div class="upload-dup-picks">${matches.map((cand,i)=>`<button type="button" class="upload-dup-pick${i===idx?' is-active':''}" data-dup-pick="${job.key}:${i}">候选 ${i+1} · ${cand.score}%</button>`).join('')}</div>`:'';
    const newSpecs=buildSpecs({size:jobSize(job),duration:job.duration,width:job.width,height:job.height});
    const oldSpecs=buildSpecs({size:m.size,duration:m.duration,width:m.width,height:m.height,groupName:m.groupName});
    return `<div class="upload-dup-notice"><div class="upload-dup-text">疑似与「${escapeHtml(m.title)}」画面重复 · 相似度 ${m.score}% · 原视频 ${bytes(m.size)}${dur?` · ${dur}`:''}${extra}</div>${picks}<div class="upload-dup-pair"><button type="button" class="upload-dup-card is-new" data-dup-compare="${job.key}" title="点击并排播放对比"><span class="upload-dup-thumb">${thumbMarkup({id:job.id,hasCover:job.hasCover,coverVersion:job.coverVersion})}</span><span class="upload-dup-card-body"><span class="upload-dup-badge is-new">刚上传</span><strong class="upload-dup-card-title">${escapeHtml(jobName(job))}</strong><small class="upload-dup-card-specs">${escapeHtml(newSpecs||bytes(jobSize(job)))}</small></span></button><button type="button" class="upload-dup-card is-old" data-dup-compare="${job.key}" title="点击并排播放对比"><span class="upload-dup-thumb">${thumbMarkup({id:m.id,coverType:m.coverType,coverVersion:m.coverVersion})}</span><span class="upload-dup-card-body"><span class="upload-dup-badge is-old">库内已有</span><strong class="upload-dup-card-title">${escapeHtml(m.title)}</strong><small class="upload-dup-card-specs">${escapeHtml(oldSpecs||bytes(m.size))}</small></span></button></div><div class="upload-dup-actions"><button type="button" class="text-button upload-dup-compare-btn" data-dup-compare="${job.key}">并排播放对比</button>${openVideo?`<button type="button" class="text-button" data-dup-open="${escapeHtml(m.id)}">查看原视频</button>`:''}<button type="button" class="text-button" data-dup-keep="${job.key}">保留两者</button><button type="button" class="text-button upload-dup-del" data-dup-delete-new="${job.key}"${job.deletingDup?' disabled':''}>${job.deletingDup?'删除中…':'删除刚上传的'}</button><button type="button" class="text-button upload-dup-del" data-dup-delete-old="${job.key}"${job.deletingDup?' disabled':''}>${job.deletingDup?'删除中…':'删除库内旧的'}</button></div></div>`;
  }
  function render() {
    list.innerHTML=jobs.map(job=>{
      const name=jobName(job),size=jobSize(job);
      const terminal=['done','failed','cancelled','preview','checking','skipped'].includes(job.status);
      const label=job.status==='skipped'&&job.duplicateResolved==='deleted-new'?'已删除重复':({queued:job.waitingGroups?'准备分组':'等待上传',uploading:`${Math.floor(job.progress)}%`,checking:'检查重复',preview:'生成预览',done:'已保存',skipped:'重复，已跳过',failed:'上传失败',cancelled:'已取消'})[job.status];
      return `<div class="upload-row" data-job="${job.key}"><div class="upload-row-header"><span class="upload-name" title="${escapeHtml(name)}">${escapeHtml(name)}</span><span class="upload-status">${bytes(size)} · ${label}${job.status==='done'?icon('check'):''}${job.status==='failed'?`<button class="text-button" data-retry="${job.key}">重试</button>`:!terminal?`<button class="icon-button" data-cancel="${job.key}" aria-label="取消 ${escapeHtml(name)}">${icon('close')}</button>`:''}</span></div><div class="upload-track"><span></span></div>${job.planNote?`<div class="upload-job-plan">${escapeHtml(job.planNote)}</div>`:''}${job.message?`<div class="${job.status==='failed'?'upload-error':'muted'}">${escapeHtml(job.message)}</div>`:''}${renderDupNotice(job)}</div>`;
    }).join('');
    for(const job of jobs)list.querySelector(`[data-job="${job.key}"] .upload-track span`).style.width=`${job.progress}%`;
    const done=jobs.filter(j=>j.status==='done').length, pending=jobs.filter(j=>['queued','uploading','checking','preview'].includes(j.status)).length;
    const failed=jobs.filter(j=>j.status==='failed').length,cancelled=jobs.filter(j=>j.status==='cancelled').length,skipped=jobs.filter(j=>j.status==='skipped').length;
    const suspected=jobs.filter(j=>Array.isArray(j.similarDuplicates)&&j.similarDuplicates.length>0&&!j.duplicateResolved).length;
    document.getElementById('upload-summary').textContent=jobs.length?`共 ${jobs.length} 个 · 已保存 ${done}${skipped?` · 重复跳过 ${skipped}`:''}${suspected?` · 疑似画面重复 ${suspected}`:''}${pending?` · 处理中 ${pending}`:''}${failed?` · 失败 ${failed}`:''}${cancelled?` · 已取消 ${cancelled}`:''}`:'等待选择视频';
    const transferring=jobs.filter(j=>j.status!=='cancelled'),total=transferring.reduce((sum,j)=>sum+jobSize(j),0);
    const transferred=transferring.reduce((sum,j)=>sum+jobSize(j)*Math.min(100,Math.max(0,j.progress))/100,0);
    const percent=total?Math.floor(transferred/total*100):0;
    document.getElementById('upload-total-progress').value=percent;
    document.getElementById('upload-total').textContent=jobs.length?`文件传输 ${percent}% · ${bytes(transferred)} / ${bytes(total)}（不含已取消）`:'可一次选择多个视频，或一起拖入';
    const retryBtn=document.getElementById('retry-failed');
    if(retryBtn)retryBtn.hidden=failed===0;
    const clearDoneBtn=document.getElementById('upload-clear-done');
    if(clearDoneBtn)clearDoneBtn.hidden=(done+skipped+cancelled)===0;
    const triageBtn=document.getElementById('upload-triage-btn');
    if(triageBtn)triageBtn.hidden=done===0;
  }
  const MAX_UPLOAD_ATTEMPTS=4;   // 首次 + 最多 3 次续传重试
  // 重试退避时间可被调用方覆盖，便于自动化测试不用真等 1 秒
  const retryWaitMs=Number.isFinite(retryDelayMs)?retryDelayMs:1000;

  // 取文件的一段用于续传。
  // 注意：老浏览器（部分 Safari / WebView / 安卓内核）的 File 没有 slice()，
  // 更麻烦的是有些实现里 slice 存在但调用会抛异常。
  // 这两种情况都必须退化为整份发送——否则异常会被当成「连接中断」，请求根本发不出去。
  function sliceFile(file,offset){
    if(!offset)return file;
    if(typeof file.slice!=='function')return file;
    try{
      const part=file.slice(offset);
      // 结果必须是可发送的 Blob；拿不到就整份发
      if(part&&typeof part==='object'&&(typeof part.size==='number'))return part;
      return file;
    }catch{
      return file;
    }
  }
  // 能否真正按字节续传：只有 slice 可用且调用不抛异常才行
  function canSlice(file){
    if(typeof file?.slice!=='function')return false;
    try{ const probe=file.slice(0); return Boolean(probe)&&typeof probe==='object'&&typeof probe.size==='number'; }
    catch{ return false; }
  }

  // 实际上传的数据（0 字节已被拒绝，这里始终是原始 File）
  const uploadSource=job=>job.uploadBody||job.file;

  function uploadChunk(job,id,{offset=0}={}) {
    const source=uploadSource(job);
    const canResume=offset>0&&canSlice(source);
    const remaining=canResume?Math.max(0,(source.size||0)-offset):(source.size||0);
    // 服务端已经收全（等于文件大小）时，发一个空请求让它落地即可，不要重传
    if(remaining===0&&offset>0){
      return new Promise((resolve,reject)=>{
        const xhr=new XMLHttpRequest();job.xhr=xhr;xhr.open('PUT',`/api/videos/${id}/file`);
        for(const [k,v]of Object.entries(authHeaders()))xhr.setRequestHeader(k,v);
        xhr.setRequestHeader('Content-Type','application/octet-stream');
        xhr.setRequestHeader('X-Upload-Offset',String(offset));
        xhr.onload=()=>{let value;try{value=JSON.parse(xhr.responseText);}catch{}
          if(xhr.status>=200&&xhr.status<300){resolve(value);return;}
          const e=new Error(`上传被拒绝（HTTP ${xhr.status}）：${value?.error||''}`);e.rejected=true;e.status=xhr.status;reject(e);};
        xhr.onerror=()=>{const e=new Error('与本地服务的连接中断。请确认手机和电脑在同一个 Wi-Fi，服务没有停止');e.network=true;reject(e);};
        xhr.onabort=()=>{const e=new Error('已取消');e.aborted=true;reject(e);};
        xhr.send(new Blob([]));
      });
    }
    return new Promise((resolve,reject)=>{
      const xhr=new XMLHttpRequest();job.xhr=xhr;xhr.open('PUT',`/api/videos/${id}/file`);
      for(const [k,v]of Object.entries(authHeaders()))xhr.setRequestHeader(k,v);
      xhr.setRequestHeader('Content-Type','application/octet-stream');
      // 告诉服务端这次从第几字节开始：服务端会保留已写入的前缀并从这里接着写
      if(offset>0)xhr.setRequestHeader('X-Upload-Offset',String(offset));
      const total=source.size||1;
      xhr.upload.onprogress=e=>{if(e.lengthComputable){job.progress=Math.min(99,(offset+e.loaded)/total*100);if(job.progress>=99&&job.status==='uploading')job.status='checking';render();}};
      xhr.onload=()=>{
        let value;try{value=JSON.parse(xhr.responseText);}catch{}
        if(xhr.status>=200&&xhr.status<300){resolve(value);return;}
        const server=(value?.error||'').trim()||(xhr.responseText||'').trim().slice(0,120);
        const error=new Error(`上传被拒绝（HTTP ${xhr.status}）${server?'：'+server:''}`);
        error.rejected=true;                    // 服务端明确回应了，不是网络问题
        error.status=xhr.status;                // 供上层区分可重试的状态（如 409）
        if(Number.isFinite(value?.receivedBytes))error.receivedBytes=value.receivedBytes;
        reject(error);
      };
      xhr.onerror=()=>{const e=new Error('与本地服务的连接中断。请确认手机和电脑在同一个 Wi-Fi，服务没有停止');e.network=true;reject(e);};
      xhr.ontimeout=()=>{const e=new Error('上传超时。请保持屏幕常亮后重试');e.network=true;reject(e);};
      xhr.onabort=()=>{const e=new Error('已取消');e.aborted=true;reject(e);};
      // 从断点开始发送剩余部分，已经传过的字节不必重传
      xhr.send(sliceFile(source,offset));
    });
  }

  // 断点续传：手机在 Wi-Fi 上传输大文件很容易断开，
  // 这里自动从服务端已经收到的位置继续，最多重试 MAX_UPLOAD_ATTEMPTS 次。
  // 浏览器不支持 File.slice 时无法续传，只能整份重来（且绝不能谎报 offset，否则文件会错位）。
  async function binaryUpload(job,id) {
    const canResume=canSlice(uploadSource(job));
    let offset=0,lastError=null;
    for(let attempt=1;attempt<=MAX_UPLOAD_ATTEMPTS;attempt++){
      try{
        // 每次尝试前问一下服务端已经收到多少（中断后前缀会保留）
        if(attempt>1&&canResume){
          try{const state=await api(`/api/videos/${id}`);if(Number.isFinite(state?.receivedBytes))offset=state.receivedBytes;}catch{}
        }
        return await uploadChunk(job,id,{offset:canResume?offset:0});
      }catch(error){
        lastError=error;
        // 用标志判断，不要靠匹配错误文本（文本很容易改，判断会跟着失效）
        if(job.cancelled)throw error;
        // 409「正在上传」是刚断线时服务端还没释放上传锁的短暂状态，稍等再试即可。
        // 这不算「明确拒绝」——如果直接放弃，手机上每次掉线都会变成彻底失败。
        const transient=error.status===409;
        // 由服务端明确拒绝、且没有可续传的进度时，重试没有意义
        if(error.rejected&&!transient&&!(Number.isFinite(error.receivedBytes)&&error.receivedBytes>0))throw error;
        if(attempt===MAX_UPLOAD_ATTEMPTS)break;
        const done=canResume&&Number.isFinite(error.receivedBytes)?error.receivedBytes:offset;
        offset=done>0?done:0;
        job.status='uploading';
        job.message=canResume
          ?`连接中断，正在从 ${(offset/1024/1024).toFixed(1)} MB 处续传（第 ${attempt+1} 次尝试）`
          :`连接中断，正在重试（第 ${attempt+1} 次尝试）`;
        render();
        await new Promise(resolve=>setTimeout(resolve,retryWaitMs));
      }
    }
    throw lastError;
  }
  // 读取整个文件，用于判断「报 0 字节」的文件到底能不能读出内容。
  // 只在上传前对 0 字节的报告做一次确认，正常文件不会走到这里。
  async function readWholeFile(file){
    if(typeof file.arrayBuffer==='function'){
      const buffer=await file.arrayBuffer();
      return new Blob([buffer],{type:file.type||'application/octet-stream'});
    }
    if(typeof FileReader==='function'){
      return await new Promise((resolve,reject)=>{
        const reader=new FileReader();
        reader.onload=()=>resolve(new Blob([reader.result],{type:file.type||'application/octet-stream'}));
        reader.onerror=()=>reject(reader.error||new Error('文件读取失败'));
        reader.readAsArrayBuffer(file);
      });
    }
    throw new Error('当前浏览器无法读取所选文件');
  }

  async function run(job) {
    active++;job.status='uploading';render();
    try {
      // 报告大小为 0 的文件一律拒绝：安卓某些内容提供器（下载目录、网盘、相册）
      // 交给浏览器的 File 会报 size=0 且读不出内容，把这种 File 直接交给 XHR，
      // 请求会在发出前被浏览器中止（表现为「连接中断」），而服务端连 PUT 都收不到。
      // 与其留下一个 0 字节的空记录，不如当场明确告诉用户这个文件有问题。
      // 判断必须放在创建上传记录之前，避免在库里留下垃圾记录。
      if(!job.file.size){
        // 再读一次确认：真读得出内容就是浏览器没拿到大小，提示用户改从本地存储选；
        // 读出来也是空的，就是文件本身坏了。
        let readable=0;
        try{ readable=(await readWholeFile(job.file)).size; }catch{}
        throw new Error(readable>0
          ? '这个文件浏览器只拿到 0 字节大小（常见于从网盘或“下载”里直接选的项目）。请先把它保存到手机本地存储，再从相册/文件里选择'
          : '文件已损坏或为空（0 字节），无法上传');
      }
      const createPayload={originalName:jobName(job),expectedSize:jobSize(job),groupId:job.groupId};
      if(Array.isArray(job.tags)&&job.tags.length>0)createPayload.tags=job.tags;
      const v=await api('/api/videos','POST',createPayload);job.id=v.id;
      if(job.cancelled){await api(`/api/videos/${v.id}`,'DELETE');job.status='cancelled';releaseJobFile(job);return;}
      const uploaded=await binaryUpload(job,v.id);
      if(uploaded?.duplicate){job.progress=100;job.status='skipped';job.message=`与「${uploaded.existing.title}」重复，已跳过`;releaseJobFile(job);render();return;}
      if(uploaded?.duration>0)job.duration=uploaded.duration;
      if(uploaded?.width>0&&uploaded?.height>0){job.width=uploaded.width;job.height=uploaded.height;}
      if(Array.isArray(uploaded?.similarDuplicates)&&uploaded.similarDuplicates.length>0){job.similarDuplicates=uploaded.similarDuplicates;job.duplicateResolved=null;job.selectedDupIndex=0;}
      if(uploaded?.classificationWarning)job.message=uploaded.classificationWarning;
      job.progress=100;job.status='preview';notify();render();
      const metadata=metadataChain.then(async()=>{
        if(job.cancelled)return;
        try {
          const result=await extractPreview(job.file);
          // 宽高与时长一起写入，供视频卡片按画面比例排版（竖屏视频排成竖卡片）
          const patch={};
          if(result.duration>0){patch.duration=result.duration;job.duration=result.duration;}
          if(result.width>0&&result.height>0){patch.width=result.width;patch.height=result.height;job.width=result.width;job.height=result.height;}
          if(Object.keys(patch).length)await api(`/api/videos/${v.id}`,'PATCH',patch);
          if(result.cover){await api(`/api/videos/${v.id}/cover`,'PUT',result.cover);job.hasCover=true;job.coverVersion=(job.coverVersion||0)+1;render();}
          else if(result.warning)job.message=[job.message,'文件已保存，'+result.warning].filter(Boolean).join(' ');
        }catch(e){job.message=[job.message,`文件已保存，预览未生成：${e.message}。可稍后重试或自行设置封面。`].filter(Boolean).join(' ');}
      });
      metadataChain=metadata.catch(()=>{});await metadata;
      job.status='done';releaseJobFile(job);notify();
    }catch(e){
      job.status=job.cancelled?'cancelled':'failed';
      job.message=job.cancelled?'':`${jobName(job)}：${e.message}`;
      if(job.cancelled)releaseJobFile(job);
      // 上报真实异常：手机上的报错只在浏览器里，服务端看不到。
      // 服务端未开启诊断日志时该请求会被忽略，不影响正常使用。
      if(!job.cancelled){
        try{
          navigator.sendBeacon?.('/client-log',`upload ${jobName(job)} size=${jobSize(job)} hasSlice=${typeof job.file?.slice} error=${e.name}:${e.message} stack=${String(e.stack||'').split('\n')[1]||''}`);
        }catch{}
      }
      // 手机上面板是可滚动的，失败细节常常在首屏之外；这里再用顶部提示报一次
      if(!job.cancelled)toast(job.message,true);
    }
    finally{job.xhr=null;active--;render();pump();}
  }
  function pump(){for(const job of jobs){if(active>=2)break;if(job.status==='queued'&&!job.waitingGroups)void run(job);}}
  function retryJob(job){job.status='queued';job.progress=0;job.cancelled=false;job.message='';}
  // 任务 key 只要在本次会话内唯一即可，不需要密码学强度。
  // 注意：crypto.randomUUID() 只在「安全上下文」（HTTPS 或 localhost）可用，
  // 局域网手机访问是 http://192.168.x.x，没有这个函数，直接调用会抛
  // "crypto.randomUUID is not a function"，导致选完文件什么都没发生。
  let keySeq=0;
  const newJobKey=()=>`job-${Date.now().toString(36)}-${(keySeq++).toString(36)}`;

  async function resolveFolderGroups(targetJobs,fallbackGroup){
    const names=[...new Set(targetJobs.map(j=>j.pendingGroupName).filter(Boolean))];
    const map={};
    let createdAny=false;
    try{
      for(let i=0;i<names.length;i+=100){
        const res=await api('/api/groups/ensure','POST',{names:names.slice(i,i+100)});
        Object.assign(map,res?.map||{});
        if(res?.groups?.some(g=>g.created))createdAny=true;
      }
      for(const job of targetJobs){
        if(job.cancelled)continue;
        if(job.pendingGroupName){
          job.groupId=map[job.pendingGroupName.toLowerCase()]||fallbackGroup;
        }
        job.waitingGroups=false;
      }
      if(createdAny)notify();
    }catch(e){
      for(const job of targetJobs){
        if(job.cancelled)continue;
        job.waitingGroups=false;
        job.status='failed';
        job.message=`${jobName(job)}：创建目录分组失败（${e.message}）`;
        releaseJobFile(job);
      }
      toast(`创建目录分组失败：${e.message}`,true);
    }
    render();
    pump();
  }

  function addFiles(files,{fromFolder=false}={}){
    const rawList=[...(files||[])];
    if(!rawList.length)return;
    const hasRelative=rawList.some(f=>Boolean(f?.webkitRelativePath||f?._relativePath));
    let list=rawList;
    if(fromFolder||hasRelative){
      list=rawList.filter(f=>isFolderVideoName(f?.name||''));
      const skipped=rawList.length-list.length;
      if(skipped>0)toast(`已自动跳过 ${skipped} 个非视频文件`);
      if(!list.length)return;
    }
    const group=document.getElementById('upload-group').value||null;
    const rawMode=document.getElementById('upload-folder-mode')?.value;
    const folderMode=FOLDER_MODES.has(rawMode)?rawMode:'manual';
    const needGroupJobs=[];
    for(const file of list){
      const relPath=file.webkitRelativePath||file._relativePath||'';
      const mapped=(fromFolder||hasRelative)&&relPath?parseFolderClassification(relPath,folderMode):{groupName:null,tags:[]};
      const planParts=[];
      if(mapped.groupName)planParts.push(`分组：${mapped.groupName}`);
      if(mapped.tags.length)planParts.push(`标签：${mapped.tags.map(t=>'#'+t).join(' ')}`);
      const job={
        key:newJobKey(),
        file,
        name:file.name,
        size:file.size,
        groupId:group,
        ...(mapped.tags.length?{tags:mapped.tags}:{}),
        ...(mapped.groupName?{pendingGroupName:mapped.groupName,waitingGroups:true}:{}),
        ...(planParts.length?{planNote:planParts.join(' · ')}:{}),
        status:'queued',
        progress:0
      };
      jobs.push(job);
      if(job.waitingGroups)needGroupJobs.push(job);
    }
    if(!dialog.open)dialog.showModal();
    render();
    if(needGroupJobs.length)void resolveFolderGroups(needGroupJobs,group);
    pump();
  }
  input.onchange=()=>{addFiles(input.files);input.value='';};
  if(folderInput)folderInput.onchange=()=>{addFiles(folderInput.files,{fromFolder:true});folderInput.value='';};
  const cmpDialog=document.getElementById('dup-compare-dialog');
  const cmpNewVid=document.getElementById('dup-compare-new-video'),cmpOldVid=document.getElementById('dup-compare-old-video');
  const cmpNewName=document.getElementById('dup-compare-new-name'),cmpOldName=document.getElementById('dup-compare-old-name');
  const cmpNewMeta=document.getElementById('dup-compare-new-meta'),cmpOldMeta=document.getElementById('dup-compare-old-meta');
  const cmpBadge=document.getElementById('dup-compare-badge'),cmpTabs=document.getElementById('dup-compare-tabs');
  const cmpPlayBtn=document.getElementById('dup-sync-play'),cmpRestartBtn=document.getElementById('dup-sync-restart');
  const cmpScrubChk=document.getElementById('dup-sync-scrub'),cmpMuteBtn=document.getElementById('dup-sync-mute');
  const cmpKeepBtn=document.getElementById('dup-compare-keep'),cmpDelNewBtn=document.getElementById('dup-compare-del-new'),cmpDelOldBtn=document.getElementById('dup-compare-del-old');
  let activeCompareJob=null,cmpMuted=true,cmpSyncing=false;

  function syncMuteUi(){
    if(cmpNewVid)cmpNewVid.muted=cmpMuted;
    if(cmpOldVid)cmpOldVid.muted=cmpMuted;
    if(cmpMuteBtn){
      cmpMuteBtn.textContent=cmpMuted?'双轨静音：开':'双轨静音：关';
      cmpMuteBtn.setAttribute?.('aria-pressed',String(cmpMuted));
    }
  }
  function syncPlayUi(){
    if(!cmpPlayBtn||!cmpNewVid||!cmpOldVid)return;
    const playing=!cmpNewVid.paused&&!cmpOldVid.paused;
    cmpPlayBtn.textContent=playing?'同步暂停':'同步播放';
  }
  function openDupCompare(job,matchIdx=job?.selectedDupIndex||0){
    if(!job||!cmpDialog)return;
    const matches=job.similarDuplicates;
    if(!Array.isArray(matches)||!matches.length)return;
    job.selectedDupIndex=Math.max(0,Math.min(matchIdx,matches.length-1));
    const m=matches[job.selectedDupIndex];
    activeCompareJob=job;
    if(cmpBadge)cmpBadge.textContent=`相似度 ${m.score}%`;
    if(cmpNewName){cmpNewName.textContent=jobName(job);cmpNewName.title=jobName(job);}
    if(cmpOldName){cmpOldName.textContent=m.title||'';cmpOldName.title=m.title||'';}
    if(cmpNewMeta)cmpNewMeta.textContent=buildSpecs({size:jobSize(job),duration:job.duration,width:job.width,height:job.height,bitrate:true})||bytes(jobSize(job));
    if(cmpOldMeta)cmpOldMeta.textContent=buildSpecs({size:m.size,duration:m.duration,width:m.width,height:m.height,groupName:m.groupName,bitrate:true})||bytes(m.size);
    if(cmpTabs){
      cmpTabs.hidden=matches.length<=1;
      cmpTabs.innerHTML=matches.length>1?matches.map((cand,i)=>`<button type="button" class="dup-compare-tab${i===job.selectedDupIndex?' is-active':''}" data-cmp-tab="${i}">候选 ${i+1}：${escapeHtml(cand.title)}（${cand.score}%）</button>`).join(''):'';
    }
    if(cmpNewVid){cmpNewVid.pause?.();cmpNewVid.src=`/media/${encodeURIComponent(job.id)}?cmp=new`;}
    if(cmpOldVid){cmpOldVid.pause?.();cmpOldVid.src=`/media/${encodeURIComponent(m.id)}?cmp=old`;}
    syncMuteUi();syncPlayUi();
    if(!cmpDialog.open)cmpDialog.showModal?.();
  }
  async function deleteUploadedDuplicate(job){
    if(!job||!job.id||job.deletingDup)return false;
    job.deletingDup=true;render();
    try{
      await api(`/api/videos/${job.id}`,'DELETE');
      job.duplicateResolved='deleted-new';
      job.status='skipped';
      notify();
      toast('已删除刚上传的重复视频');
      return true;
    }catch(err){
      toast(err.message,true);
      return false;
    }finally{
      job.deletingDup=false;
      render();
    }
  }
  async function deleteExistingDuplicate(job){
    const picked=activeMatch(job);
    if(!job||!picked||job.deletingDup)return false;
    const targetId=picked.match.id;
    job.deletingDup=true;render();
    try{
      await api(`/api/videos/${targetId}`,'DELETE');
      job.similarDuplicates=job.similarDuplicates.filter(x=>x.id!==targetId);
      job.selectedDupIndex=0;
      if(!job.similarDuplicates.length)job.duplicateResolved='deleted-old';
      notify();
      toast('已删除库内旧视频，保留刚上传的视频');
      return true;
    }catch(err){
      toast(err.message,true);
      return false;
    }finally{
      job.deletingDup=false;
      render();
    }
  }
  if(cmpTabs)cmpTabs.onclick=e=>{
    const tab=e.target?.closest?.('[data-cmp-tab]');
    if(!tab||!activeCompareJob)return;
    openDupCompare(activeCompareJob,Number(tab.dataset.cmpTab)||0);
    render();
  };
  if(cmpPlayBtn)cmpPlayBtn.onclick=()=>{
    if(!cmpNewVid||!cmpOldVid)return;
    if(cmpNewVid.paused||cmpOldVid.paused){
      if(cmpScrubChk?.checked){const t=Number(cmpNewVid.currentTime)||0;if(Math.abs((Number(cmpOldVid.currentTime)||0)-t)>0.25)cmpOldVid.currentTime=t;}
      cmpNewVid.play?.()?.catch?.(()=>{});
      cmpOldVid.play?.()?.catch?.(()=>{});
    }else{
      cmpNewVid.pause?.();
      cmpOldVid.pause?.();
    }
    syncPlayUi();
  };
  if(cmpRestartBtn)cmpRestartBtn.onclick=()=>{
    if(!cmpNewVid||!cmpOldVid)return;
    cmpSyncing=true;
    cmpNewVid.currentTime=0;cmpOldVid.currentTime=0;
    cmpNewVid.play?.()?.catch?.(()=>{});cmpOldVid.play?.()?.catch?.(()=>{});
    cmpSyncing=false;syncPlayUi();
  };
  if(cmpMuteBtn)cmpMuteBtn.onclick=()=>{cmpMuted=!cmpMuted;syncMuteUi();};
  for(const [srcVid,dstVid] of [[cmpNewVid,cmpOldVid],[cmpOldVid,cmpNewVid]]){
    if(!srcVid||!dstVid)continue;
    srcVid.addEventListener?.('play',()=>{if(cmpSyncing||!cmpScrubChk?.checked){syncPlayUi();return;}cmpSyncing=true;if(dstVid.paused)dstVid.play?.()?.catch?.(()=>{});cmpSyncing=false;syncPlayUi();});
    srcVid.addEventListener?.('pause',()=>{if(cmpSyncing||!cmpScrubChk?.checked){syncPlayUi();return;}cmpSyncing=true;if(!dstVid.paused)dstVid.pause?.();cmpSyncing=false;syncPlayUi();});
    srcVid.addEventListener?.('seeked',()=>{if(cmpSyncing||!cmpScrubChk?.checked)return;cmpSyncing=true;if(Math.abs((Number(dstVid.currentTime)||0)-(Number(srcVid.currentTime)||0))>0.25)dstVid.currentTime=srcVid.currentTime;cmpSyncing=false;});
  }
  if(cmpKeepBtn)cmpKeepBtn.onclick=()=>{if(activeCompareJob){activeCompareJob.duplicateResolved='kept';render();}cmpDialog?.close?.();};
  if(cmpDelNewBtn)cmpDelNewBtn.onclick=async()=>{if(activeCompareJob&&await deleteUploadedDuplicate(activeCompareJob))cmpDialog?.close?.();};
  if(cmpDelOldBtn)cmpDelOldBtn.onclick=async()=>{
    if(!activeCompareJob)return;
    const job=activeCompareJob;
    if(await deleteExistingDuplicate(job)){
      if(Array.isArray(job.similarDuplicates)&&job.similarDuplicates.length>0)openDupCompare(job,0);
      else cmpDialog?.close?.();
    }
  };
  cmpDialog?.addEventListener?.('close',()=>{
    activeCompareJob=null;
    for(const v of [cmpNewVid,cmpOldVid]){if(!v)continue;v.pause?.();v.removeAttribute?.('src');v.load?.();}
    syncPlayUi();
  });

  list.onclick=async e=>{
    const cancel=e.target.closest('[data-cancel]'),retry=e.target.closest('[data-retry]');
    const dupCompare=e.target.closest('[data-dup-compare]'),dupPick=e.target.closest('[data-dup-pick]');
    const dupOpen=e.target.closest('[data-dup-open]'),dupKeep=e.target.closest('[data-dup-keep]');
    const dupDeleteNew=e.target.closest('[data-dup-delete-new]'),dupDeleteOld=e.target.closest('[data-dup-delete-old]');
    if(cancel){const job=jobs.find(j=>j.key===cancel.dataset.cancel);job.cancelled=true;job.waitingGroups=false;job.xhr?.abort();if(job.status==='queued'){job.status='cancelled';releaseJobFile(job);render();}}
    if(retry){const job=jobs.find(j=>j.key===retry.dataset.retry);retryJob(job);render();pump();}
    if(dupPick){const [key,idxStr]=dupPick.dataset.dupPick.split(':');const job=jobs.find(j=>j.key===key);if(job){job.selectedDupIndex=Number(idxStr)||0;render();}return;}
    if(dupCompare){const job=jobs.find(j=>j.key===dupCompare.dataset.dupCompare);if(job)openDupCompare(job);return;}
    if(dupOpen){openVideo?.(dupOpen.dataset.dupOpen);return;}
    if(dupKeep){const job=jobs.find(j=>j.key===dupKeep.dataset.dupKeep);if(job){job.duplicateResolved='kept';render();}return;}
    if(dupDeleteNew){const job=jobs.find(j=>j.key===dupDeleteNew.dataset.dupDeleteNew);await deleteUploadedDuplicate(job);return;}
    if(dupDeleteOld){const job=jobs.find(j=>j.key===dupDeleteOld.dataset.dupDeleteOld);await deleteExistingDuplicate(job);}
  };
  document.getElementById('retry-failed').onclick=()=>{for(const job of jobs)if(job.status==='failed')retryJob(job);render();pump();};
  const clearDoneBtn=document.getElementById('upload-clear-done');
  if(clearDoneBtn){
    clearDoneBtn.hidden=true;
    clearDoneBtn.onclick=()=>{
      for(let i=jobs.length-1;i>=0;i--){
        if(['done','skipped','cancelled'].includes(jobs[i].status))jobs.splice(i,1);
      }
      render();
    };
  }
  const triageBtn=document.getElementById('upload-triage-btn');
  if(triageBtn)triageBtn.hidden=true;
  document.getElementById('choose-files').onclick=()=>input.click();
  const chooseFolder=document.getElementById('choose-folder');
  if(chooseFolder&&folderInput)chooseFolder.onclick=()=>folderInput.click();
  document.addEventListener?.('paste',e=>{
    if(e.target?.closest?.('input,textarea,select,[contenteditable="true"],[contenteditable=""]')||e.target?.isContentEditable)return;
    const items=[...(e.clipboardData?.items||[])];
    const itemFiles=items.filter(it=>it?.kind==='file').map(it=>it.getAsFile?.()).filter(Boolean);
    const rawFiles=itemFiles.length?itemFiles:[...(e.clipboardData?.files||[])];
    const videoFiles=rawFiles.filter(f=>f?.type?.startsWith?.('video/')||isFolderVideoName(f?.name||''));
    if(!videoFiles.length)return;
    e.preventDefault?.();
    const uploadGroup=document.getElementById('upload-group');
    if(!dialog?.open&&uploadGroup)uploadGroup.value=currentGroup();
    addFiles(videoFiles);
  });
  let depth=0;const drop=document.getElementById('drop-zone');
  document.addEventListener('dragenter',e=>{if([...e.dataTransfer?.types||[]].includes('Files')){depth++;drop.classList.remove('hidden');}});
  document.addEventListener('dragleave',()=>{depth=Math.max(0,depth-1);if(!depth)drop.classList.add('hidden');});
  document.addEventListener('dragover',e=>{if([...e.dataTransfer?.types||[]].includes('Files'))e.preventDefault();});
  document.addEventListener('drop',e=>{
    const items=[...(e.dataTransfer?.items||[])];
    const hasDir=items.some(it=>typeof it.webkitGetAsEntry==='function'&&it.webkitGetAsEntry()?.isDirectory);
    if(hasDir){
      e.preventDefault();depth=0;drop.classList.add('hidden');
      if(!dialog.open)document.getElementById('upload-group').value=currentGroup();
      collectDroppedFiles(e.dataTransfer).then(({files,fromFolder})=>addFiles(files,{fromFolder})).catch(err=>toast(err.message,true));
      return;
    }
    if(e.dataTransfer?.files.length){e.preventDefault();depth=0;drop.classList.add('hidden');if(!dialog.open)document.getElementById('upload-group').value=currentGroup();addFiles(e.dataTransfer.files);}
  });
  window.addEventListener('beforeunload',e=>{if(jobs.some(j=>['queued','uploading','checking','preview'].includes(j.status))){e.preventDefault();e.returnValue='';}});
  return {addFiles};
}


export function setupCoverPicker({dialog,input,video,panel,choose,capture,preview,status,timeline,timeLabel,onBusy=()=>{},captureFrame=captureVideoFrame,urlApi=URL}){
  let revision=0,id=null,selected=null,previewUrl='',busy=false,scrubbing=false;
  const mediaActive=()=>Boolean(id&&!panel.hidden&&video.src);
  function render(){
    capture.disabled=busy||!mediaActive()||video.readyState<2||video.seeking||Boolean(video.error);
    const length=Number.isFinite(video.duration)?video.duration:0;
    timeline.disabled=!mediaActive()||length<=0;
    if(timeline.max!==String(length))timeline.max=String(length);
    if(!scrubbing)timeline.value=String(Number.isFinite(video.currentTime)?video.currentTime:0);
    timeLabel.textContent=`${Number(timeline.value).toFixed(2)} / ${length.toFixed(2)} 秒`;
  }
  function setBusy(value){busy=value;onBusy(value);render();}
  function clearPreview(){if(previewUrl)urlApi.revokeObjectURL(previewUrl);previewUrl='';preview.removeAttribute('src');preview.hidden=true;}
  function showPreview(blob){clearPreview();previewUrl=urlApi.createObjectURL(blob);preview.src=previewUrl;preview.hidden=false;}
  function reset(next={}){
    revision++;id=next.id||null;selected=null;input.value='';scrubbing=false;
    video.pause();video.removeAttribute('src');video.load();panel.hidden=true;clearPreview();
    choose.disabled=!id||next.available===false;status.textContent='选中的画面或图片将在保存修改后成为封面';setBusy(false);
  }
  choose.addEventListener('click',()=>{
    if(choose.disabled||!id)return;
    panel.hidden=false;if(!video.getAttribute?.('src')){video.muted=true;video.playsInline=true;video.preload='metadata';video.src='/media/'+encodeURIComponent(id);}
    status.textContent='播放或拖动进度，暂停到想要的画面后取作封面';render();
  });
  function seekSelection(){
    if(timeline.disabled)return;
    const length=Number(video.duration),time=Number(timeline.value);if(!Number.isFinite(length)||length<=0||!Number.isFinite(time))return;
    video.pause();video.currentTime=Math.max(0,Math.min(time,Math.max(0,length-.001)));render();
  }
  timeline.addEventListener('pointerdown',()=>{if(!timeline.disabled){scrubbing=true;video.pause();}});
  timeline.addEventListener('input',seekSelection);
  function finishScrub(){if(scrubbing){seekSelection();scrubbing=false;render();}}
  timeline.addEventListener('pointerup',finishScrub);
  timeline.addEventListener('change',finishScrub);
  timeline.addEventListener('blur',finishScrub);
  timeline.addEventListener('pointercancel',()=>{scrubbing=false;render();});
  capture.addEventListener('click',async()=>{
    if(capture.disabled)return;
    const ticket=++revision;video.pause();setBusy(true);status.textContent='正在取出当前画面…';
    try{
      const result=await captureFrame(video);
      if(ticket!==revision)return;
      showPreview(result.cover);selected=result.cover;input.value='';status.textContent='已选取当前画面；点击保存修改后生效';
    }catch(error){if(ticket===revision)status.textContent=error.message||'无法取出画面，请换一个位置或上传图片';}
    finally{if(ticket===revision)setBusy(false);}
  });
  input.addEventListener('change',()=>{
    revision++;selected=input.files?.[0]||null;setBusy(false);
    if(selected){showPreview(selected);status.textContent='已选择图片；点击保存修改后生效';}
    else{clearPreview();status.textContent='未选择新封面，保存将保留原封面';}
  });
  for(const event of ['loadedmetadata','durationchange','loadeddata','seeked','seeking','timeupdate','emptied'])video.addEventListener(event,render);
  video.addEventListener('error',()=>{if(mediaActive()&&video.error){status.textContent='当前浏览器无法读取此视频画面；仍可上传封面图片';render();}});
  dialog.addEventListener('close',()=>reset());
  render();return {reset,get cover(){return selected;},get busy(){return busy;}};
}

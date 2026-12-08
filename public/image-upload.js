import {api,authHeaders} from './api.js';
import {escapeHtml,bytes,toast} from './ui.js';

export async function thumbnailFromFile(file) {
  const url=URL.createObjectURL(file),image=new Image();let canvas,timer;
  try{
    await new Promise((resolve,reject)=>{timer=setTimeout(()=>reject(new Error('生成缩略图超时')),20000);image.onload=resolve;image.onerror=()=>reject(new Error('浏览器无法解码'));image.src=url;});
    const width=image.naturalWidth,height=image.naturalHeight;
    if(!width||!height)throw new Error('图片尺寸无法识别');
    canvas=document.createElement('canvas');const ratio=Math.min(320/width,240/height,1);canvas.width=Math.max(1,Math.round(width*ratio));canvas.height=Math.max(1,Math.round(height*ratio));
    const context=canvas.getContext('2d');
    const keepAlpha=file?.type==='image/png'||file?.type==='image/webp'||/\.png$/i.test(file?.name||'');
    if(!keepAlpha){context.fillStyle='#171c20';context.fillRect(0,0,canvas.width,canvas.height);}
    context.drawImage(image,0,0,canvas.width,canvas.height);
    const blob=await new Promise(resolve=>canvas.toBlob(resolve,keepAlpha?'image/png':'image/jpeg',.85));if(!blob)throw new Error('缩略图生成失败');
    return {blob,width,height};
  }finally{clearTimeout(timer);image.onload=image.onerror=null;image.removeAttribute('src');URL.revokeObjectURL(url);if(canvas){canvas.width=canvas.height=0;}}
}
export function setupImageUploads({refresh,makeThumbnail=thumbnailFromFile}) {
  const el=id=>document.getElementById(id),jobs=[];let running=false;
  function render(){
    const saved=jobs.filter(j=>j.saved).length,failed=jobs.filter(j=>j.state==='failed'||j.state==='thumb-failed').length,canceled=jobs.filter(j=>j.state==='canceled').length,pending=jobs.filter(j=>['waiting','uploading','thumbnail'].includes(j.state)).length,skipped=jobs.filter(j=>j.state==='skipped').length;
    el('upload-summary').textContent=jobs.length?`共 ${jobs.length} 张 · 已保存 ${saved}${skipped?` · 重复跳过 ${skipped}`:''} · 待完成 ${pending} · 失败 ${failed} · 已取消 ${canceled}`:'等待选择图片';
    el('retry-failed').hidden=failed===0;
    const labels={waiting:'等待上传',uploading:'正在上传',thumbnail:'原图已保存，生成缩略图',done:'原图与缩略图已保存',skipped:'重复，已跳过','thumb-failed':'原图已保存，缩略图失败',failed:'上传失败',canceled:'已取消'};
    el('upload-list').innerHTML=jobs.map((j,i)=>`<div class="upload-row"><strong>${escapeHtml(j.name)}</strong><small>${bytes(j.size)} · ${labels[j.state]}${j.error?'：'+escapeHtml(j.error):''}</small><progress value="${j.progress}" max="100" aria-label="${escapeHtml(j.name)}上传进度"></progress>${['waiting','uploading'].includes(j.state)?`<button data-cancel="${i}">取消</button>`:['failed','thumb-failed','canceled'].includes(j.state)?`<button data-retry="${i}">重试</button>`:''}</div>`).join('');
  }
  function transfer(job){return new Promise((resolve,reject)=>{
    const xhr=new XMLHttpRequest();job.xhr=xhr;xhr.open('PUT',`/api/images/${job.id}/file`);for(const [k,v]of Object.entries(authHeaders()))xhr.setRequestHeader(k,v);
    xhr.upload.onprogress=e=>{if(e.lengthComputable){job.progress=Math.round(e.loaded/e.total*100);render();}};
    xhr.onload=()=>{let data;try{data=JSON.parse(xhr.responseText);}catch{reject(new Error('服务响应异常，请重试'));return;}if(xhr.status>=200&&xhr.status<300)resolve(data);else reject(new Error(data.error||'上传失败'));};
    xhr.onerror=()=>reject(new Error('连接中断，请重试'));xhr.onabort=()=>reject(new Error('已取消'));xhr.send(job.file);
  });}
  async function cleanup(job){if(!job.id||job.saved)return;const id=job.id;job.id=null;try{await api('/api/images/'+id,'DELETE');}catch(error){if(error.status===409){await new Promise(resolve=>setTimeout(resolve,100));await api('/api/images/'+id,'DELETE').catch(()=>{});}}}
  async function run(job){
    try{
      if(!job.saved){job.state='uploading';render();const row=await api('/api/images','POST',{originalName:job.name,expectedSize:job.size});job.id=row.id;
        if(job.cancelled)throw new Error('已取消');const uploaded=await transfer(job);job.progress=100;
        if(uploaded?.duplicate){job.state='skipped';job.error=`与「${uploaded.existing.title}」重复`;job.id=null;job.file=null;render();return;}
        job.saved=true;
      }
      if(job.cancelled){job.state='done';return;}
      job.state='thumbnail';job.error='';render();await refresh().catch(()=>{});
      try{const {blob,width,height}=await makeThumbnail(job.file);await api('/api/images/'+job.id+'/thumbnail','PUT',blob);
        // Actual decode dimensions are optional metadata, never used to allocate the viewer.
        if(width<=100000&&height<=100000)await api('/api/images/'+job.id,'PATCH',{width,height});job.state='done';job.file=null;
      }catch(error){job.state='thumb-failed';job.error=error.message;}
    }catch(error){job.state=job.cancelled?'canceled':'failed';job.error=job.cancelled?'':error.message;await cleanup(job);
    }finally{job.xhr=null;render();await refresh().catch(()=>{});}
  }
  async function pump(){if(running)return;running=true;try{let job;while((job=jobs.find(j=>j.state==='waiting')))await run(job);}finally{running=false;render();}}
  function cancel(index){const job=jobs[index];if(!job||!['waiting','uploading'].includes(job.state))return;job.cancelled=true;if(job.state==='waiting')job.state='canceled';job.xhr?.abort();render();}
  function retry(index){const job=jobs[index];if(!job||!['failed','thumb-failed','canceled'].includes(job.state))return;job.state='waiting';job.cancelled=false;job.error='';job.progress=job.saved?100:0;render();void pump();}
  function addFiles(files){for(const file of files){if(!file.size){toast('空文件无法作为图片上传',true);continue;}jobs.push({file,name:file.name,size:file.size,id:null,saved:false,state:'waiting',progress:0,error:'',cancelled:false});}el('upload-dialog').showModal();render();void pump();}
  el('upload-list').onclick=e=>{const b=e.target.closest('button');if(b?.dataset.cancel!==undefined)cancel(Number(b.dataset.cancel));if(b?.dataset.retry!==undefined)retry(Number(b.dataset.retry));};
  el('retry-failed').onclick=()=>{jobs.forEach((j,i)=>{if(['failed','thumb-failed'].includes(j.state))retry(i);});};
  if(typeof HTMLButtonElement==='undefined'||!('commandForElement' in HTMLButtonElement.prototype)){
    el('upload-button').onclick=el('empty-upload').onclick=()=>{el('upload-dialog').showModal();};
    el('close-upload').onclick=()=>el('upload-dialog').close();
  }
  el('choose-files').onclick=()=>el('file-input').click();el('file-input').onchange=e=>{addFiles([...e.target.files]);e.target.value='';};
  let dragDepth=0;
  document.addEventListener('dragenter',e=>{if([...e.dataTransfer.types].includes('Files')){e.preventDefault();dragDepth++;el('drop-overlay').hidden=false;}});
  document.addEventListener('dragover',e=>{if([...e.dataTransfer.types].includes('Files'))e.preventDefault();});
  document.addEventListener('dragleave',()=>{if(--dragDepth<=0){dragDepth=0;el('drop-overlay').hidden=true;}});
  document.addEventListener('drop',e=>{e.preventDefault();dragDepth=0;el('drop-overlay').hidden=true;if(e.dataTransfer.files.length)addFiles([...e.dataTransfer.files]);});
  window.addEventListener('beforeunload',e=>{if(jobs.some(j=>['waiting','uploading','thumbnail'].includes(j.state))){e.preventDefault();e.returnValue='';}});
  return {addFiles,cancel,get active(){return jobs.some(j=>['waiting','uploading','thumbnail'].includes(j.state));}};
}

import {api} from './api.js';
import {escapeHtml,toast} from './ui.js';

function emptyConditions(){
  return {orientation:'',minDuration:null,maxDuration:null,minSizeMb:null,maxSizeMb:null,minShortSide:null,maxShortSide:null,extensions:[]};
}

function normalizeRule(rule,fallbackGroupId=''){
  const cond={...emptyConditions(),...(rule?.conditions&&typeof rule.conditions==='object'?rule.conditions:{})};
  return {
    ...(rule?.id?{id:rule.id}:{}),
    field:rule?.field||'filename',
    matchMode:rule?.matchMode||'any',
    keywords:Array.isArray(rule?.keywords)?[...rule.keywords]:[],
    excludeKeywords:Array.isArray(rule?.excludeKeywords)?[...rule.excludeKeywords]:[],
    conditions:{...cond,extensions:Array.isArray(cond.extensions)?[...cond.extensions]:[]},
    groupId:rule?.groupId||fallbackGroupId,
    enabled:rule?.enabled!==false
  };
}

function hasAdvanced(rule){
  const c=rule.conditions||emptyConditions();
  return Boolean(
    rule.field==='attributes'||
    (rule.excludeKeywords&&rule.excludeKeywords.length)||
    c.orientation||
    c.minDuration!==null||c.maxDuration!==null||
    c.minSizeMb!==null||c.maxSizeMb!==null||
    c.minShortSide!==null||c.maxShortSide!==null||
    (c.extensions&&c.extensions.length)
  );
}

export function setupClassification({getGroups,refresh,createGroup=()=>{}}){
  const $=id=>document.getElementById(id),dialog=$('classification-dialog');
  let draft=[],dirty=false,loaded=false,busy=false,preview=null,lastBatch=null,revision=0,suspendedDraft=null,metaPollTimer=null;
  const message=(value,error=false)=>{$('classify-message').textContent=value;$('classify-message').classList.toggle('upload-error',error);};
  const getConflictMode=()=>{const v=$('classify-conflict')?.value;return v==='first'||v==='skip'?v:'skip';};
  const stopMetaPolling=()=>{if(metaPollTimer){clearTimeout(metaPollTimer);metaPollTimer=null;}};

  function renderState(){
    const enabled=draft.some(r=>r.enabled);
    $('classify-save').disabled=busy||!loaded;
    $('classify-preview').disabled=busy||!loaded||!enabled;
    $('classify-apply').disabled=busy||!loaded||dirty||!preview?.changed;
    $('classify-apply').textContent=preview?.changed?`执行分类 · ${preview.changed} 个视频`:'执行分类';
    $('classify-undo').disabled=busy||!loaded||!lastBatch;
    $('classify-undo').textContent=lastBatch?`撤销最近一次 · ${lastBatch.count} 个`:'暂无可撤销的分类';
    $('classify-add').disabled=busy||!loaded||!getGroups().length||draft.length>=100;
    $('classify-scope').disabled=busy||!loaded;$('classify-new').disabled=busy||!loaded;
    if($('classify-conflict'))$('classify-conflict').disabled=busy||!loaded;
    $('classify-rules').querySelectorAll('input,select,textarea,button').forEach(el=>el.disabled=busy||!loaded);
    $('classify-dirty').textContent=dirty?'规则有修改（预览时将自动保存）。':loaded?'规则已保存。':'';
  }
  function invalidate(){revision++;preview=null;$('classify-result').replaceChildren();renderState();}
  function markDirty(){dirty=true;invalidate();}

  function renderMetaStatus(st){
    const textEl=$('classify-meta-status'),scanBtn=$('classify-meta-scan'),cancelBtn=$('classify-meta-cancel'),prog=$('classify-meta-progress');
    if(!st||typeof st.total!=='number')return;
    const running=Boolean(st.job?.running);
    if(textEl){
      if(!st.ffprobeAvailable){
        textEl.textContent='未检测到本地 ffprobe，暂不支持容器内嵌元数据扫描（其余规则可正常使用）。';
      }else if(running){
        textEl.textContent=`正在扫描容器元数据 ${st.job.done} / ${st.job.total}…`;
      }else{
        textEl.textContent=`内嵌元数据已索引 ${st.indexed} / ${st.total} 个${st.pending?`（待扫描 ${st.pending} 个）`:' · 已全部就绪'}`;
      }
    }
    if(scanBtn)scanBtn.disabled=running||!st.ffprobeAvailable;
    if(cancelBtn){cancelBtn.hidden=!running;cancelBtn.classList?.toggle?.('hidden',!running);}
    if(prog){
      prog.hidden=!running;
      prog.classList?.toggle?.('hidden',!running);
      if(running&&st.job.total>0)prog.value=Math.round(st.job.done/st.job.total*100);
    }
  }

  async function refreshMetaStatus(){
    try{
      const scope=$('classify-scope')?.value==='all'?'all':'ungrouped';
      const st=await api(`/api/classification/metadata/status?scope=${scope}`);
      renderMetaStatus(st);
      return st;
    }catch{
      return null;
    }
  }

  function renderRules(){
    const groups=getGroups();
    $('classify-rules').innerHTML=draft.length?draft.map((rawRule,i)=>{
      const r=normalizeRule(rawRule,groups[0]?.id||'');
      draft[i]=r;
      const cond=r.conditions;
      const isAttr=r.field==='attributes';
      const openAdvanced=hasAdvanced(r)?' open':'';
      const kwPlaceholder=r.matchMode==='regex'?'每行一个正则表达式，例如：^\\[旅拍\\]|202[45]':'每行一个关键词，例如：旅行';
      const kwHelp=isAttr?'按视频属性匹配时可不填关键词。':r.matchMode==='regex'?'每行一个正则表达式（忽略大小写），最多10个；命中任一即符合。':r.matchMode==='all'?'每行一个关键词，需同时包含全部关键词才命中（AND）。':'每行一个，最多10个；包含任一关键词，忽略大小写。';
      return `<section class="classification-rule" data-rule="${i}">
        <div class="rule-heading">
          <strong>规则 ${i+1}</strong>
          <label class="check-row"><input type="checkbox" data-field="enabled" ${r.enabled?'checked':''}>启用规则 ${i+1}</label>
          <span class="rule-move-btns">
            <button type="button" class="text-button" data-move-up="${i}" ${i===0?'disabled':''} aria-label="上移规则 ${i+1}">上移</button>
            <button type="button" class="text-button" data-move-down="${i}" ${i===draft.length-1?'disabled':''} aria-label="下移规则 ${i+1}">下移</button>
          </span>
          <button type="button" class="text-button" data-remove="${i}" aria-label="删除规则 ${i+1}">删除</button>
        </div>
        <div class="rule-fields">
          <label class="field">匹配字段<select data-field="field">
            <option value="filename" ${r.field==='filename'?'selected':''}>文件名</option>
            <option value="title" ${r.field==='title'?'selected':''}>标题</option>
            <option value="tags" ${r.field==='tags'?'selected':''}>标签</option>
            <option value="metadata" ${r.field==='metadata'?'selected':''}>内嵌元数据（ffprobe）</option>
            <option value="attributes" ${r.field==='attributes'?'selected':''}>仅视频属性（不看文字）</option>
          </select></label>
          <label class="field">匹配方式<select data-field="matchMode" ${isAttr?'disabled':''}>
            <option value="any" ${r.matchMode==='any'?'selected':''}>包含任一关键词（OR）</option>
            <option value="all" ${r.matchMode==='all'?'selected':''}>同时包含全部（AND）</option>
            <option value="regex" ${r.matchMode==='regex'?'selected':''}>正则表达式</option>
          </select></label>
          <label class="field rule-target">目标分组<select data-field="groupId">${groups.map(g=>`<option value="${g.id}" ${r.groupId===g.id?'selected':''}>${escapeHtml(g.name)}</option>`).join('')}</select></label>
          <label class="field rule-keywords${isAttr?' hidden':''}">关键词<textarea data-field="keywords" rows="2" maxlength="1009" placeholder="${kwPlaceholder}">${escapeHtml(r.keywords.join('\n'))}</textarea><small>${kwHelp}</small></label>
          <details class="rule-advanced"${openAdvanced}>
            <summary>高级条件：排除词（NOT）与画面/时长/体积/格式</summary>
            <div class="rule-cond-grid">
              <label class="field rule-excludes">排除词（命中任一即跳过）<textarea data-field="excludeKeywords" rows="2" maxlength="1009" placeholder="每行一个排除词，例如：花絮">${escapeHtml(r.excludeKeywords.join('\n'))}</textarea></label>
              <label class="field">画面方向<select data-cond="orientation"><option value="" ${cond.orientation===''?'selected':''}>不限方向</option><option value="portrait" ${cond.orientation==='portrait'?'selected':''}>仅竖屏</option><option value="landscape" ${cond.orientation==='landscape'?'selected':''}>仅横屏</option></select></label>
              <label class="field">扩展名（逗号分隔）<input type="text" data-cond="extensions" value="${escapeHtml((cond.extensions||[]).join(', '))}" placeholder="例如：mp4, mov"></label>
              <label class="field">最小时长（秒）<input type="number" min="0" step="1" data-cond="minDuration" value="${cond.minDuration??''}" placeholder="不限"></label>
              <label class="field">最大时长（秒）<input type="number" min="0" step="1" data-cond="maxDuration" value="${cond.maxDuration??''}" placeholder="不限"></label>
              <label class="field">最小短边（像素）<input type="number" min="1" step="1" data-cond="minShortSide" value="${cond.minShortSide??''}" placeholder="如 1080"></label>
              <label class="field">最大短边（像素）<input type="number" min="1" step="1" data-cond="maxShortSide" value="${cond.maxShortSide??''}" placeholder="不限"></label>
              <label class="field">最小体积（MB）<input type="number" min="0" step="0.1" data-cond="minSizeMb" value="${cond.minSizeMb??''}" placeholder="不限"></label>
              <label class="field">最大体积（MB）<input type="number" min="0" step="0.1" data-cond="maxSizeMb" value="${cond.maxSizeMb??''}" placeholder="不限"></label>
            </div>
          </details>
        </div>
      </section>`;
    }).join(''):`<p class="muted">${groups.length?'还没有规则。点击“添加规则”开始。':'请先创建分组，再添加规则。'}</p>`;
    renderState();
  }

  function renderPreview(result){
    const samples=Array.isArray(result?.samples)?result.samples:[];
    const groups=Array.isArray(result?.groups)?result.groups:[];
    const conflictSamples=Array.isArray(result?.conflictSamples)?result.conflictSamples:[];
    const rows=samples.map(v=>`<tr><td><strong>${escapeHtml(v.title)}</strong><small>${escapeHtml(v.originalName)}</small></td><td>${escapeHtml(v.from)}</td><td>${escapeHtml(v.to)}</td></tr>`).join('');
    $('classify-result').innerHTML=`<div class="classification-counts"><span>预计移动 <strong>${result.changed??0}</strong></span><span>冲突跳过 <strong>${result.conflicts??0}</strong></span><span>未匹配 <strong>${result.unmatched??0}</strong></span><span>分组相同 <strong>${result.unchanged??0}</strong></span></div><p class="muted">扫描 ${result.scanned??0} 个，范围内 ${result.eligible??0} 个；保留范围外已分组 ${result.excludedGrouped??0} 个。预览10分钟有效，新预览替换旧预览。</p>${groups.length?`<div class="classification-targets">${groups.map(g=>`<span class="tag">${escapeHtml(g.name)} · ${g.count}</span>`).join('')}</div>`:''}${rows?`<p class="muted">以下最多展示50个移动样例，执行涵盖本次预览的全部 ${result.changed??0} 个。</p><div class="classification-table"><table><thead><tr><th>视频</th><th>原分组</th><th>目标分组</th></tr></thead><tbody>${rows}</tbody></table></div>`:''}${conflictSamples.length?`<details><summary>查看冲突样例（最多10个）</summary>${conflictSamples.map(v=>`<p class="muted">${escapeHtml(v.originalName)} → ${escapeHtml(v.targets.join(' / '))}</p>`).join('')}</details>`:''}`;
    renderState();
  }

  const run=fn=>async()=>{
    if(busy)return;busy=true;renderState();
    try{await fn();}catch(error){
      if(error.status===409)invalidate();
      message(error.status===404?'请停止并重新启动映库，再打开自动分类。当前服务尚未加载新版功能。':error.message,true);
    }finally{busy=false;renderState();}
  };

  $('classify-add').onclick=()=>{
    if(busy||!loaded||draft.length>=100||!getGroups().length)return;
    draft.push(normalizeRule({},getGroups()[0].id));
    markDirty();renderRules();
  };

  const editRule=e=>{
    const row=e.target.closest('[data-rule]');if(!row)return;
    const r=draft[Number(row.dataset.rule)];if(!r)return;
    const field=e.target.dataset?.field,condKey=e.target.dataset?.cond;
    if(field){
      if(field==='enabled')r.enabled=e.target.checked;
      else if(field==='keywords'||field==='excludeKeywords')r[field]=e.target.value.split(/\r?\n/).map(k=>k.trim()).filter(Boolean);
      else r[field]=e.target.value;
      markDirty();
      if(e.type==='change'&&(field==='field'||field==='matchMode'))renderRules();
      return;
    }
    if(condKey){
      r.conditions=r.conditions||emptyConditions();
      if(condKey==='orientation')r.conditions.orientation=e.target.value;
      else if(condKey==='extensions')r.conditions.extensions=e.target.value.split(/[,，\s]+/).map(s=>s.trim().replace(/^\.+/,'').toLowerCase()).filter(Boolean);
      else{
        const raw=String(e.target.value??'').trim();
        r.conditions[condKey]=raw===''?null:Number(raw);
      }
      markDirty();
    }
  };
  $('classify-rules').oninput=editRule;$('classify-rules').onchange=editRule;
  $('classify-rules').onclick=e=>{
    if(busy)return;
    const removeBtn=e.target.closest('[data-remove]');
    if(removeBtn){draft.splice(Number(removeBtn.dataset.remove),1);markDirty();renderRules();return;}
    const upBtn=e.target.closest('[data-move-up]');
    if(upBtn){const idx=Number(upBtn.dataset.moveUp);if(idx>0){[draft[idx-1],draft[idx]]=[draft[idx],draft[idx-1]];markDirty();renderRules();}return;}
    const downBtn=e.target.closest('[data-move-down]');
    if(downBtn){const idx=Number(downBtn.dataset.moveDown);if(idx<draft.length-1){[draft[idx+1],draft[idx]]=[draft[idx],draft[idx+1]];markDirty();renderRules();}}
  };

  $('classify-scope').onchange=()=>{invalidate();message('范围已改变，请重新预览。');void refreshMetaStatus();};
  $('classify-new').onchange=markDirty;
  if($('classify-conflict'))$('classify-conflict').onchange=markDirty;

  $('classify-create-group').onclick=()=>{
    if(busy)return;
    suspendedDraft={
      rules:draft.map(r=>normalizeRule(r)),
      dirty,
      applyToNewUploads:$('classify-new').checked,
      conflictMode:getConflictMode()
    };
    dialog.close();
    createGroup();
  };

  async function saveDraft(){
    const generation=revision;
    const result=await api('/api/classification','PUT',{
      rules:draft,
      applyToNewUploads:$('classify-new').checked,
      conflictMode:getConflictMode()
    });
    if(generation!==revision||!dialog.open)return false;
    draft=(result.rules||[]).map(r=>normalizeRule(r));
    if($('classify-conflict'))$('classify-conflict').value=result.conflictMode==='first'?'first':'skip';
    lastBatch=result.lastBatch;dirty=false;invalidate();renderRules();
    return true;
  }

  $('classify-save').onclick=run(async()=>{
    if(!loaded)return;
    if(!(await saveDraft()))return;
    message('规则已保存，可预览现有视频的分类结果。');
  });

  $('classify-preview').onclick=run(async()=>{
    if(!loaded||!draft.some(r=>r.enabled))return;
    const autoSaved=dirty;
    if(autoSaved){
      message('正在自动保存规则…');
      if(!(await saveDraft()))return;
    }else{
      invalidate();
    }
    const generation=revision;
    message(autoSaved?'已自动保存规则，正在预览…':'正在匹配资料，请稍候…');
    const result=await api('/api/classification/preview','POST',{scope:$('classify-scope').value});
    if(generation!==revision||!dialog.open)return;
    preview=result;renderPreview(result);
    message(autoSaved?'已自动保存规则并完成预览，尚未移动视频。冲突和未匹配项保持原样。':'预览完成，尚未移动视频。冲突和未匹配项保持原样。');
  });

  $('classify-apply').onclick=run(async()=>{
    if(!loaded||dirty||!preview?.changed)return;const token=preview.token,generation=revision;message('正在执行分类，请稍候…');
    const result=await api('/api/classification/apply','POST',{token});
    const config=await api('/api/classification');await refresh();
    if(generation!==revision||!dialog.open)return;lastBatch=config.lastBatch;invalidate();message(`已移动 ${result.moved} 个视频。可撤销这次分类；下一次分类将替换撤销记录。`);toast(`已分类 ${result.moved} 个视频`);
  });

  $('classify-undo').onclick=run(async()=>{
    if(!loaded||!lastBatch)return;const batchId=lastBatch.id,generation=revision;
    const result=await api('/api/classification/undo','POST',{batchId});const config=await api('/api/classification');await refresh();
    if(generation!==revision||!dialog.open)return;lastBatch=config.lastBatch;invalidate();message(`已恢复 ${result.restored} 个；跳过 ${result.skipped} 个（后来改组、删除或原分组已不存在）。`);
  });

  if($('classify-meta-scan'))$('classify-meta-scan').onclick=async()=>{
    stopMetaPolling();
    try{
      const scope=$('classify-scope')?.value==='all'?'all':'ungrouped';
      const st=await api('/api/classification/metadata/scan','POST',{scope});
      renderMetaStatus(st);
      if(st?.job?.running){
        const poll=async()=>{
          if(!dialog.open)return;
          const next=await refreshMetaStatus();
          if(next?.job?.running){metaPollTimer=setTimeout(()=>{poll().catch(()=>{});},500);}
          else{toast('内嵌元数据扫描完成');}
        };
        metaPollTimer=setTimeout(()=>{poll().catch(()=>{});},500);
      }else{
        toast('当前范围内嵌元数据均已最新');
      }
    }catch(e){toast(e.message,true);}
  };

  if($('classify-meta-cancel'))$('classify-meta-cancel').onclick=()=>{
    stopMetaPolling();
    void api('/api/classification/metadata/cancel','POST',{}).then(()=>refreshMetaStatus()).catch(()=>{});
  };

  dialog.addEventListener('close',()=>{stopMetaPolling();invalidate();});

  return {async open(){
    if(busy){toast('正在处理分类，请稍后再打开');return;}
    const resumed=suspendedDraft;suspendedDraft=null;
    loaded=false;dirty=false;draft=[];lastBatch=null;invalidate();
    $('classify-scope').value='ungrouped';
    $('classify-new').checked=false;
    if($('classify-conflict'))$('classify-conflict').value='skip';
    renderRules();dialog.showModal();message('正在读取规则设置…');
    await run(async()=>{
      const generation=revision,config=await api('/api/classification');
      if(generation!==revision||!dialog.open)return;
      draft=(resumed?.rules||config.rules||[]).map(r=>normalizeRule(r));
      dirty=resumed?.dirty||false;
      lastBatch=config.lastBatch;
      $('classify-new').checked=resumed?.applyToNewUploads??config.applyToNewUploads;
      if($('classify-conflict'))$('classify-conflict').value=(resumed?.conflictMode||config.conflictMode)==='first'?'first':'skip';
      loaded=true;renderRules();
      message(resumed?'已保留创建分组前的规则草稿。请检查并保存。':'所有匹配都在本机完成，不走 AI、不连云端。');
      void refreshMetaStatus();
    })();
  }};
}

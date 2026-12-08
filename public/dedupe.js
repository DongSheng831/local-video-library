import { api } from './api.js';
import { bytes, duration, escapeHtml, icon, toast } from './ui.js';
import { computeFrameFeatures, mergeFrameFeatures } from './visual-hash.js';

export function setupDedupe({ refresh, confirmAction, openVideo } = {}) {
  const $ = id => document.getElementById(id);
  const dialog = $('dedupe-dialog');
  const cmpDialog = $('dedupe-compare-dialog');

  let scope = 'all';
  let sensitivity = 'standard';
  let groups = [];
  let selected = new Set();
  let dismissedCount = 0;
  let dirty = false;
  let scanPolling = null;
  let browserScanCancelled = false;
  let activeCmp = null;
  let cmpMuted = true;
  let cmpSyncing = false;

  const fmtRes = (w, h) => (w > 0 && h > 0 ? `${w}×${h}` : '');
  const fmtBitrate = (sz, dur) => (sz > 0 && dur > 0 ? `${((sz * 8) / dur / 1e6).toFixed(1)} Mbps` : '');
  const buildSpecs = m => [
    fmtRes(m.width, m.height),
    bytes(m.size || 0),
    fmtBitrate(m.size, m.duration),
    m.duration > 0 ? duration(m.duration) : '',
    m.groupName || '未分组',
    m.favorite ? '已收藏' : ''
  ].filter(Boolean).join(' · ');

  const confLabel = c => (c === 'high' ? '高置信重复' : c === 'medium' ? '疑似重复' : '宽松匹配');

  function stopPolling() {
    if (scanPolling) { clearTimeout(scanPolling); scanPolling = null; }
  }

  function renderBatchBar(data = null) {
    const summary = $('dedupe-summary');
    const resetBtn = $('dedupe-reset-dismissed');
    const recBtn = $('dedupe-select-recommended');
    const clearBtn = $('dedupe-clear-selection');
    const delBtn = $('dedupe-delete-selected');

    const totalRec = groups.reduce((s, g) => s + g.members.filter(m => !m.recommendedKeep).length, 0);
    if (summary && data) {
      if (groups.length > 0) {
        summary.textContent = `共发现 ${groups.length} 组疑似重复（${data.duplicateVideoCount} 个视频，清理建议删除项可释放 ${bytes(data.reclaimableBytes || 0)}）`;
      } else if (data.indexed < 2) {
        summary.textContent = '已索引的内容指纹不足 2 个，请先点击上方「开始内容扫描」。';
      } else if (data.unindexed > 0) {
        summary.textContent = `当前未发现重复视频（仍有 ${data.unindexed} 个视频未建立内容指纹，可继续扫描）。`;
      } else {
        summary.textContent = '当前范围未发现内容重复的视频；若需放宽条件可切换「宽松」严格度。';
      }
    }
    if (resetBtn) {
      resetBtn.hidden = dismissedCount === 0;
      resetBtn.textContent = `恢复已忽略的 ${dismissedCount} 对`;
    }
    if (recBtn) recBtn.disabled = totalRec === 0;
    if (clearBtn) clearBtn.disabled = selected.size === 0;
    if (delBtn) {
      delBtn.disabled = selected.size === 0;
      delBtn.textContent = `删除已选 (${selected.size})`;
    }
  }

  function renderGroups() {
    const list = $('dedupe-list');
    if (!list) return;
    if (!groups.length) {
      list.innerHTML = `<div class="triage-empty"><h3>暂无疑似重复视频</h3><p class="muted">内容排重基于视频画面与时长特征对比，即使重新编码或改了文件名也能识别。</p></div>`;
      return;
    }
    list.innerHTML = groups.map((g, gi) => {
      const membersHtml = g.members.map((m, mi) => {
        const checked = selected.has(m.id);
        const thumb = m.coverType
          ? `<img src="/covers/${encodeURIComponent(m.id)}?v=${m.coverVersion || 0}" alt="" loading="lazy">`
          : `<video muted playsinline preload="metadata" src="/media/${encodeURIComponent(m.id)}#t=0.5" aria-hidden="true"></video>`;
        return `<article class="dedupe-member${m.recommendedKeep ? ' is-recommended' : ''}${checked ? ' is-selected' : ''}" data-id="${escapeHtml(m.id)}"><label class="dedupe-check-wrap"><input type="checkbox" data-dedupe-check="${escapeHtml(m.id)}"${checked ? ' checked' : ''} aria-label="勾选删除 ${escapeHtml(m.title)}"><span>${checked ? '已选删除' : '勾选删除'}</span></label><div class="dedupe-thumb">${thumb}<span class="dedupe-dur">${duration(m.duration)}</span>${m.recommendedKeep ? '<span class="dedupe-keep-badge">推荐保留</span>' : `<span class="dedupe-score-badge">${m.similarity}%</span>`}</div><div class="dedupe-member-info"><strong class="dedupe-member-title" title="${escapeHtml(m.title)}">${escapeHtml(m.title)}</strong><div class="dedupe-member-meta muted">${escapeHtml(buildSpecs(m))}</div></div><div class="dedupe-member-actions"><button type="button" class="text-button" data-dedupe-cmp="${gi}:${mi}">并排对比</button>${openVideo ? `<button type="button" class="text-button" data-dedupe-play="${escapeHtml(m.id)}">播放</button>` : ''}<button type="button" class="text-button upload-dup-del" data-dedupe-del="${escapeHtml(m.id)}">删此条</button></div></article>`;
      }).join('');

      return `<section class="dedupe-group" data-group-idx="${gi}"><div class="dedupe-group-head"><div class="dedupe-group-title"><span class="dedupe-confidence is-${escapeHtml(g.confidence)}">${confLabel(g.confidence)}</span><strong>相似度 ${g.maxScore}% · 共 ${g.count} 个</strong><span class="muted">可释放 ${bytes(g.reclaimableBytes || 0)}</span></div><div class="dedupe-group-actions"><button type="button" class="button secondary" data-dedupe-cmp-group="${gi}">并排对比</button><button type="button" class="text-button" data-dedupe-dismiss="${gi}">不是重复（忽略）</button></div></div><div class="dedupe-members">${membersHtml}</div></section>`;
    }).join('');
  }

  async function loadDuplicates() {
    const data = await api(`/api/triage/duplicates?scope=${encodeURIComponent(scope)}&sensitivity=${encodeURIComponent(sensitivity)}`);
    groups = Array.isArray(data?.groups) ? data.groups : [];
    dismissedCount = Number(data?.dismissedCount) || 0;
    const validIds = new Set(groups.flatMap(g => g.members.map(m => m.id)));
    for (const id of [...selected]) if (!validIds.has(id)) selected.delete(id);
    renderBatchBar(data);
    renderGroups();
    return data;
  }

  function renderScanUi(st) {
    const statusEl = $('dedupe-scan-status');
    const prog = $('dedupe-scan-progress');
    const startBtn = $('dedupe-scan-start');
    const cancelBtn = $('dedupe-scan-cancel');
    if (!st) return;
    const running = Boolean(st.job?.running);
    if (prog) {
      prog.classList?.toggle?.('hidden', !running);
      if (running && st.job?.total > 0) prog.value = Math.round((st.job.done / st.job.total) * 100);
    }
    if (cancelBtn) cancelBtn.classList?.toggle?.('hidden', !running);
    if (startBtn) {
      startBtn.disabled = running;
      startBtn.textContent = running ? '扫描中…' : st.pending > 0 ? `继续内容扫描 (${st.pending})` : '重新扫描内容';
    }
    if (statusEl) {
      statusEl.textContent = running
        ? `正在扫描内容指纹 (${st.job?.done || 0}/${st.job?.total || 0})…`
        : `已索引 ${st.indexed || 0} / ${st.total || 0}${st.pending > 0 ? ` · 待扫描 ${st.pending}` : ' · 已就绪'}`;
    }
  }

  async function loadStatus() {
    const st = await api(`/api/triage/status?scope=${encodeURIComponent(scope)}`);
    renderScanUi(st);
    return st;
  }

  async function runBrowserCoverScan(pendingIds) {
    browserScanCancelled = false;
    const cancelBtn = $('dedupe-scan-cancel'), startBtn = $('dedupe-scan-start');
    const prog = $('dedupe-scan-progress'), statusEl = $('dedupe-scan-status');
    if (cancelBtn) cancelBtn.classList?.remove?.('hidden');
    if (startBtn) startBtn.disabled = true;
    if (prog) { prog.classList?.remove?.('hidden'); prog.value = 0; }
    const batch = [];
    for (let i = 0; i < pendingIds.length; i++) {
      if (browserScanCancelled) break;
      const id = pendingIds[i];
      try {
        const img = new Image();
        img.src = `/covers/${encodeURIComponent(id)}`;
        await new Promise((res, rej) => { img.onload = res; img.onerror = rej; });
        const canvas = document.createElement('canvas');
        canvas.width = 16; canvas.height = 16;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0, 16, 16);
        const feat = computeFrameFeatures(ctx.getImageData(0, 0, 16, 16).data, 4);
        const merged = mergeFrameFeatures([feat]);
        batch.push({ videoId: id, ...merged });
      } catch {}
      if (batch.length >= 12 || i === pendingIds.length - 1) {
        if (batch.length) { await api('/api/triage/fingerprints', 'POST', { items: batch.splice(0) }); }
      }
      if (prog) prog.value = Math.round(((i + 1) / pendingIds.length) * 100);
      if (statusEl) statusEl.textContent = `浏览器端提取封面指纹 (${i + 1}/${pendingIds.length})…`;
    }
    await loadStatus();
    await loadDuplicates();
  }

  async function startScan() {
    stopPolling();
    const res = await api('/api/triage/scan', 'POST', { scope, force: false });
    renderScanUi(res);
    if (res.mode === 'browser-cover' && Array.isArray(res.pendingIds) && res.pendingIds.length) {
      await runBrowserCoverScan(res.pendingIds);
      return;
    }
    if (res.job?.running) {
      const poll = async () => {
        const st = await loadStatus();
        if (st.job?.running) {
          scanPolling = setTimeout(() => { poll().catch(() => {}); }, 600);
        } else {
          await loadDuplicates();
        }
      };
      scanPolling = setTimeout(() => { poll().catch(() => {}); }, 600);
    } else {
      await loadDuplicates();
    }
  }

  async function deleteIds(ids) {
    const unique = [...new Set(ids)].filter(Boolean);
    if (!unique.length) return false;
    const delSet = new Set(unique);
    const wipesGroup = groups.some(g => g.members.every(m => delSet.has(m.id)));
    const msg = wipesGroup
      ? `将永久删除所选的 ${unique.length} 个视频。\n注意：已选中某组内的全部视频，删除后该组将不保留任何副本！`
      : `将永久删除所选的 ${unique.length} 个重复视频（保留未勾选的副本），此操作不可恢复。`;
    if (confirmAction) {
      const ok = await confirmAction('删除重复视频', msg, { confirmText: `删除 ${unique.length} 个` });
      if (!ok) return false;
    }
    await api('/api/videos/delete', 'POST', { ids: unique });
    for (const id of unique) selected.delete(id);
    dirty = true;
    toast(`已删除 ${unique.length} 个重复视频`);
    await Promise.all([loadStatus(), loadDuplicates()]);
    return true;
  }

  async function dismissGroup(group) {
    if (!group?.members?.length) return false;
    await api('/api/triage/duplicates/dismiss', 'POST', { ids: group.members.map(m => m.id) });
    for (const m of group.members) selected.delete(m.id);
    toast('已标记为不是重复，后续排重不再提示');
    await loadDuplicates();
    return true;
  }

  const cmpLeftVid = $('dedupe-cmp-left-video'), cmpRightVid = $('dedupe-cmp-right-video');
  const cmpLeftName = $('dedupe-cmp-left-name'), cmpRightName = $('dedupe-cmp-right-name');
  const cmpLeftMeta = $('dedupe-cmp-left-meta'), cmpRightMeta = $('dedupe-cmp-right-meta');
  const cmpBadge = $('dedupe-cmp-badge'), cmpTabs = $('dedupe-cmp-tabs');
  const cmpPlayBtn = $('dedupe-sync-play'), cmpRestartBtn = $('dedupe-sync-restart');
  const cmpScrubChk = $('dedupe-sync-scrub'), cmpMuteBtn = $('dedupe-sync-mute');

  function syncMuteUi() {
    if (cmpLeftVid) cmpLeftVid.muted = cmpMuted;
    if (cmpRightVid) cmpRightVid.muted = cmpMuted;
    if (cmpMuteBtn) {
      cmpMuteBtn.textContent = cmpMuted ? '双轨静音：开' : '双轨静音：关';
      cmpMuteBtn.setAttribute?.('aria-pressed', String(cmpMuted));
    }
  }
  function syncPlayUi() {
    if (!cmpPlayBtn || !cmpLeftVid || !cmpRightVid) return;
    cmpPlayBtn.textContent = (!cmpLeftVid.paused && !cmpRightVid.paused) ? '同步暂停' : '同步播放';
  }
  function openCompare(group, leftIdx = 0, rightIdx = 1) {
    if (!group?.members || group.members.length < 2 || !cmpDialog) return;
    const li = Math.max(0, Math.min(leftIdx, group.members.length - 1));
    let ri = Math.max(0, Math.min(rightIdx, group.members.length - 1));
    if (ri === li) ri = li === 0 ? 1 : 0;
    const left = group.members[li], right = group.members[ri];
    activeCmp = { group, leftIdx: li, rightIdx: ri };
    if (cmpBadge) cmpBadge.textContent = `相似度 ${right.similarity || group.maxScore}%`;
    if (cmpLeftName) { cmpLeftName.textContent = left.title || ''; cmpLeftName.title = left.title || ''; }
    if (cmpRightName) { cmpRightName.textContent = right.title || ''; cmpRightName.title = right.title || ''; }
    if (cmpLeftMeta) cmpLeftMeta.textContent = buildSpecs(left);
    if (cmpRightMeta) cmpRightMeta.textContent = buildSpecs(right);
    if (cmpTabs) {
      const others = group.members.map((m, idx) => ({ m, idx })).filter(x => x.idx !== li);
      cmpTabs.hidden = others.length <= 1;
      cmpTabs.innerHTML = others.length > 1
        ? others.map(({ m, idx }) => `<button type="button" class="dup-compare-tab${idx === ri ? ' is-active' : ''}" data-dcmp-tab="${idx}">对比：${escapeHtml(m.title)}（${m.similarity}%）</button>`).join('')
        : '';
    }
    if (cmpLeftVid) { cmpLeftVid.pause?.(); cmpLeftVid.src = `/media/${encodeURIComponent(left.id)}?dcmp=a`; }
    if (cmpRightVid) { cmpRightVid.pause?.(); cmpRightVid.src = `/media/${encodeURIComponent(right.id)}?dcmp=b`; }
    syncMuteUi(); syncPlayUi();
    if (!cmpDialog.open) cmpDialog.showModal?.();
  }

  if (cmpTabs) cmpTabs.onclick = e => {
    const tab = e.target?.closest?.('[data-dcmp-tab]');
    if (!tab || !activeCmp) return;
    openCompare(activeCmp.group, activeCmp.leftIdx, Number(tab.dataset.dcmpTab) || 0);
  };
  if (cmpPlayBtn) cmpPlayBtn.onclick = () => {
    if (!cmpLeftVid || !cmpRightVid) return;
    if (cmpLeftVid.paused || cmpRightVid.paused) {
      if (cmpScrubChk?.checked) { const t = Number(cmpLeftVid.currentTime) || 0; if (Math.abs((Number(cmpRightVid.currentTime) || 0) - t) > 0.25) cmpRightVid.currentTime = t; }
      cmpLeftVid.play?.()?.catch?.(() => {});
      cmpRightVid.play?.()?.catch?.(() => {});
    } else {
      cmpLeftVid.pause?.(); cmpRightVid.pause?.();
    }
    syncPlayUi();
  };
  if (cmpRestartBtn) cmpRestartBtn.onclick = () => {
    if (!cmpLeftVid || !cmpRightVid) return;
    cmpSyncing = true;
    cmpLeftVid.currentTime = 0; cmpRightVid.currentTime = 0;
    cmpLeftVid.play?.()?.catch?.(() => {}); cmpRightVid.play?.()?.catch?.(() => {});
    cmpSyncing = false; syncPlayUi();
  };
  if (cmpMuteBtn) cmpMuteBtn.onclick = () => { cmpMuted = !cmpMuted; syncMuteUi(); };
  for (const [src, dst] of [[cmpLeftVid, cmpRightVid], [cmpRightVid, cmpLeftVid]]) {
    if (!src || !dst) continue;
    src.addEventListener?.('play', () => { if (cmpSyncing || !cmpScrubChk?.checked) { syncPlayUi(); return; } cmpSyncing = true; if (dst.paused) dst.play?.()?.catch?.(() => {}); cmpSyncing = false; syncPlayUi(); });
    src.addEventListener?.('pause', () => { if (cmpSyncing || !cmpScrubChk?.checked) { syncPlayUi(); return; } cmpSyncing = true; if (!dst.paused) dst.pause?.(); cmpSyncing = false; syncPlayUi(); });
    src.addEventListener?.('seeked', () => { if (cmpSyncing || !cmpScrubChk?.checked) return; cmpSyncing = true; if (Math.abs((Number(dst.currentTime) || 0) - (Number(src.currentTime) || 0)) > 0.25) dst.currentTime = src.currentTime; cmpSyncing = false; });
  }
  if ($('dedupe-cmp-dismiss')) $('dedupe-cmp-dismiss').onclick = async () => {
    if (!activeCmp) return;
    const grp = activeCmp.group;
    cmpDialog?.close?.();
    await dismissGroup(grp);
  };
  if ($('dedupe-cmp-del-left')) $('dedupe-cmp-del-left').onclick = async () => {
    if (!activeCmp) return;
    const id = activeCmp.group.members[activeCmp.leftIdx]?.id;
    if (id && await deleteIds([id])) cmpDialog?.close?.();
  };
  if ($('dedupe-cmp-del-right')) $('dedupe-cmp-del-right').onclick = async () => {
    if (!activeCmp) return;
    const id = activeCmp.group.members[activeCmp.rightIdx]?.id;
    if (id && await deleteIds([id])) cmpDialog?.close?.();
  };
  cmpDialog?.addEventListener?.('close', () => {
    activeCmp = null;
    for (const v of [cmpLeftVid, cmpRightVid]) { if (!v) continue; v.pause?.(); v.removeAttribute?.('src'); v.load?.(); }
    syncPlayUi();
  });

  if ($('dedupe-scope')) $('dedupe-scope').onchange = e => { scope = e.target.value || 'all'; void Promise.all([loadStatus(), loadDuplicates()]); };
  if ($('dedupe-sensitivity')) $('dedupe-sensitivity').onchange = e => { sensitivity = e.target.value || 'standard'; void loadDuplicates(); };
  if ($('dedupe-scan-start')) $('dedupe-scan-start').onclick = () => void startScan();
  if ($('dedupe-scan-cancel')) $('dedupe-scan-cancel').onclick = () => { browserScanCancelled = true; stopPolling(); void api('/api/triage/scan/cancel', 'POST', {}).then(() => loadStatus()); };
  if ($('dedupe-refresh')) $('dedupe-refresh').onclick = () => void Promise.all([loadStatus(), loadDuplicates()]);
  if ($('dedupe-select-recommended')) $('dedupe-select-recommended').onclick = () => {
    for (const g of groups) for (const m of g.members) if (!m.recommendedKeep) selected.add(m.id);
    renderBatchBar(); renderGroups();
  };
  if ($('dedupe-clear-selection')) $('dedupe-clear-selection').onclick = () => { selected.clear(); renderBatchBar(); renderGroups(); };
  if ($('dedupe-delete-selected')) $('dedupe-delete-selected').onclick = () => deleteIds([...selected]);
  if ($('dedupe-reset-dismissed')) $('dedupe-reset-dismissed').onclick = async () => {
    await api('/api/triage/duplicates/reset-dismissed', 'POST', {});
    toast('已恢复已忽略的重复配对');
    await loadDuplicates();
  };

  if ($('dedupe-list')) {
    $('dedupe-list').onchange = e => {
      const box = e.target?.closest?.('[data-dedupe-check]');
      if (!box) return;
      const id = box.dataset.dedupeCheck;
      if (box.checked) selected.add(id); else selected.delete(id);
      renderBatchBar();
      const card = box.closest?.('.dedupe-member');
      card?.classList?.toggle?.('is-selected', Boolean(box.checked));
    };
    $('dedupe-list').onclick = async e => {
      const cmpMember = e.target?.closest?.('[data-dedupe-cmp]');
      if (cmpMember) {
        const [gi, mi] = cmpMember.dataset.dedupeCmp.split(':').map(Number);
        const grp = groups[gi];
        if (grp) openCompare(grp, mi === 0 ? 0 : 0, mi === 0 ? 1 : mi);
        return;
      }
      const cmpGrp = e.target?.closest?.('[data-dedupe-cmp-group]');
      if (cmpGrp) { const grp = groups[Number(cmpGrp.dataset.dedupeCmpGroup)]; if (grp) openCompare(grp, 0, 1); return; }
      const playBtn = e.target?.closest?.('[data-dedupe-play]');
      if (playBtn) { openVideo?.(playBtn.dataset.dedupePlay); return; }
      const delBtn = e.target?.closest?.('[data-dedupe-del]');
      if (delBtn) { await deleteIds([delBtn.dataset.dedupeDel]); return; }
      const dismissBtn = e.target?.closest?.('[data-dedupe-dismiss]');
      if (dismissBtn) { const grp = groups[Number(dismissBtn.dataset.dedupeDismiss)]; if (grp) await dismissGroup(grp); }
    };
  }

  dialog?.addEventListener?.('close', () => {
    stopPolling();
    browserScanCancelled = true;
    if (cmpDialog?.open) cmpDialog.close?.();
    if (dirty) { dirty = false; void refresh?.(); }
  });

  async function open() {
    dirty = false;
    if ($('dedupe-scope')) $('dedupe-scope').value = scope;
    if ($('dedupe-sensitivity')) $('dedupe-sensitivity').value = sensitivity;
    if (dialog && !dialog.open) dialog.showModal?.();
    await Promise.all([loadStatus(), loadDuplicates()]);
  }

  return { open };
}

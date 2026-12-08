const paths={
  play:'M8 5v14l11-7z',grid:'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  heart:'M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1.1-1.1a5.5 5.5 0 0 0-7.8 7.8L12 21l8.8-8.6a5.5 5.5 0 0 0 0-7.8z',
  clock:'M12 8v4l3 2 M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0',folder:'M3 7V5a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  plus:'M12 5v14 M5 12h14',search:'M21 21l-5-5 M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0',upload:'M12 16V3 M7 8l5-5 5 5 M4 16v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4',
  film:'M3 3h18v18H3z M7 3v18 M17 3v18 M3 7h4 M3 12h4 M3 17h4 M17 7h4 M17 12h4 M17 17h4',
  logout:'M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3 M10 17l-5-5 5-5 M5 12h11',
  more:'M5 12h.01 M12 12h.01 M19 12h.01',close:'M6 6l12 12 M6 18L18 6',check:'M5 12l4 4L19 6',lock:'M6 11h12v10H6z M8 11V7a4 4 0 0 1 8 0v4',
  edit:'M16 3l5 5-12 12-6 1 1-6z M14 5l5 5',trash:'M3 6h18 M9 6V3h6v3 M5 6l1 15h12l1-15 M10 10v7 M14 10v7',
  back:'M15 5l-7 7 7 7',next:'M9 5l7 7-7 7',info:'M12 11v6 M12 7h.01 M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0',refresh:'M20 4v6h-6 M4 20v-6h6 M5 8a8 8 0 0 1 13-3l2 5 M19 16a8 8 0 0 1-13 3l-2-5',
  chevron:'M6 9l6 6 6-6',
  expand:'M8 3H5a2 2 0 0 0-2 2v3 M16 3h3a2 2 0 0 1 2 2v3 M16 21h3a2 2 0 0 0 2-2v-3 M8 21H5a2 2 0 0 1-2-2v-3',
  compress:'M3 8h3a2 2 0 0 0 2-2V3 M21 8h-3a2 2 0 0 1-2-2V3 M21 16h-3a2 2 0 0 0-2 2v3 M3 16h3a2 2 0 0 1 2 2v3',
  speaker:'M11 5 6 9H3v6h3l5 4z M15.5 8.5a5 5 0 0 1 0 7 M18.5 5.5a9 9 0 0 1 0 13',
  speakerMuted:'M11 5 6 9H3v6h3l5 4z M16 9l5 6 M21 9l-5 6',
  sidebar:'M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z M9 3v18',
  arrowUp:'M12 19V5 M5 12l7-7 7 7',
  zap:'M13 2 3 14h9l-1 8 10-12h-9z',
  layers:'M12 2 2 7l10 5 10-5-10-5z M2 17l10 5 10-5 M2 12l10 5 10-5',
  undo:'M3 7v6h6 M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13',
};
export function icon(name) { return `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[name] || paths.film}"/></svg>`; }
export const escapeHtml=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
export function duration(value) { if (!Number.isFinite(value) || value <= 0) return '待识别'; const n=Math.floor(value); return n>=3600 ? `${Math.floor(n/3600)}:${String(Math.floor(n/60)%60).padStart(2,'0')}:${String(n%60).padStart(2,'0')}` : `${Math.floor(n/60)}:${String(n%60).padStart(2,'0')}`; }
export function bytes(n=0) { const units=['B','KB','MB','GB','TB']; let i=0; while(n>=1024&&i<4){n/=1024;i++;} return `${i ? n.toFixed(n<10?1:0) : n} ${units[i]}`; }
export function toast(message,error=false) {
  const node=document.createElement('div'); node.className=`toast${error?' error':''}`; node.setAttribute('role',error?'alert':'status');
  node.innerHTML=icon(error?'info':'check'); const span=document.createElement('span');span.textContent=message;node.append(span);
  document.getElementById('toasts').append(node);setTimeout(()=>node.remove(),error?7000:3500);
}
export function fillIcons(root=document) { root.querySelectorAll('[data-icon]').forEach(node=>node.innerHTML=icon(node.dataset.icon)); }

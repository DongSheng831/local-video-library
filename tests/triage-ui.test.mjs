import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { parseTagInput, mergeTags, tagLabel } from '../public/tags.js';
import { computeFrameFeatures, mergeFrameFeatures } from '../public/visual-hash.js';

function makeElement(id, elements) {
  const classes = new Set(), attrs = new Map(), listeners = {}, children = [];
  const el = {
    id, value: '', textContent: '', innerHTML: '', hidden: false, disabled: false, checked: true, open: false,
    dataset: {}, children,
    classList: {
      add(c) { classes.add(c); },
      remove(c) { classes.delete(c); },
      toggle(c, f) { const next = f === undefined ? !classes.has(c) : Boolean(f); next ? classes.add(c) : classes.delete(c); return next; },
      contains(c) { return classes.has(c); }
    },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    addEventListener(name, fn) { (listeners[name] ??= []).push(fn); },
    listeners,
    append(...nodes) { children.push(...nodes); },
    replaceChildren(...nodes) { children.length = 0; el.innerHTML = ''; children.push(...nodes); },
    remove() {},
    focus() { el._focused = true; },
    blur() { el._focused = false; },
    click() { el.onclick?.({ target: el }); },
    showModal() { el.open = true; },
    close() { el.open = false; for (const fn of listeners.close ?? []) fn(); },
    closest() { return null; },
    querySelector(sel) {
      if (sel.startsWith('[data-cluster-group="')) {
        const cid = sel.match(/="([^"]+)"/)?.[1];
        return { value: elements.get(`__cluster_group_${cid}`)?.value || 'g1' };
      }
      if (sel.startsWith('[data-cluster-tag-input="')) {
        return { value: '' };
      }
      return null;
    },
    querySelectorAll(sel) {
      if (sel.startsWith('[data-cluster-member="')) {
        const cid = sel.match(/="([^"]+)"/)?.[1];
        return el._clusterBoxes?.[cid] || [];
      }
      return [];
    }
  };
  return el;
}

function triageFixture() {
  const elements = new Map();
  const el = id => {
    if (!elements.has(id)) elements.set(id, makeElement(id, elements));
    return elements.get(id);
  };
  el('triage-scope').value = 'ungrouped';
  el('triage-sort').value = 'newest';
  el('triage-cluster-scope').value = 'ungrouped';
  el('triage-cluster-preset').value = 'standard';

  const groups = [
    { id: 'g1', name: '旅行', count: 0 },
    { id: 'g2', name: '美食', count: 0 }
  ];
  const videos = [
    { id: 'v1', title: '视频一', originalName: 'a.mp4', tags: [], groupId: null, size: 100, duration: 20, favorite: false, coverType: 'image/png', coverVersion: 1, hasFingerprint: true },
    { id: 'v2', title: '视频二（相似）', originalName: 'b.mp4', tags: [], groupId: null, size: 120, duration: 22, favorite: false, coverType: 'image/png', coverVersion: 1, hasFingerprint: true },
    { id: 'v3', title: '视频三', originalName: 'c.mp4', tags: [], groupId: null, size: 140, duration: 25, favorite: false, coverType: 'image/png', coverVersion: 1, hasFingerprint: false }
  ];
  const apiCalls = [];
  let createdVideos = [];
  const api = async (path, method = 'GET', body) => {
    apiCalls.push({ path, method, body });
    if (path === '/api/library') return { groups: structuredClone(groups) };
    if (path.startsWith('/api/triage/queue')) return { items: structuredClone(videos), total: videos.length, indexed: 2, ungrouped: videos.length };
    if (path.startsWith('/api/triage/similar/v1')) return { videoId: 'v1', hasFingerprint: true, items: [{ ...videos[1], score: 92, reason: '画面高度相似' }] };
    if (path.startsWith('/api/triage/similar/')) return { videoId: 'other', hasFingerprint: false, items: [] };
    if (path.startsWith('/api/triage/status')) return { scope: 'ungrouped', total: 3, indexed: 2, pending: 1, ffmpegAvailable: true, job: null };
    if (path.startsWith('/api/triage/clusters')) {
      return {
        scope: 'ungrouped', preset: 'standard', total: 3, indexed: 2, unindexed: 1, clusteredCount: 2, clusterCount: 1,
        clusters: [{ id: 'cluster-1', seedId: 'v1', count: 2, avgScore: 92, members: [{ ...videos[0], similarity: 100, isSeed: true }, { ...videos[1], similarity: 92, isSeed: false }] }]
      };
    }
    if (path === '/api/triage/assign') {
      const prev = body.ids.map(id => {
        const target = videos.find(v => v.id === id);
        const snap = { id, groupId: target.groupId, tags: [...target.tags] };
        if (body.groupId !== undefined) target.groupId = body.groupId;
        return snap;
      });
      return { ok: true, updated: body.ids.length, previous: prev };
    }
    if (path === '/api/triage/restore') {
      for (const e of body.entries) {
        const target = videos.find(v => v.id === e.id);
        if (target && e.groupId !== undefined) target.groupId = e.groupId;
        if (target && e.tags !== undefined) target.tags = [...e.tags];
      }
      return { ok: true, restored: body.entries.length, skipped: 0 };
    }
    return { ok: true };
  };

  const source = readFileSync(new URL('../public/triage.js', import.meta.url), 'utf8')
    .replace(/^import .*;\s*$/gm, '')
    .replace(/export function /g, 'function ');

  const storage = new Map();
  const sandbox = {
    document: {
      getElementById: el,
      createElement(tag) {
        const node = {
          tagName: tag.toUpperCase(), className: '', controls: false, playsInline: false, loop: false,
          muted: false, defaultMuted: false, preload: '', src: '', poster: '', paused: false,
          children: [],
          append(...c) { this.children.push(...c); },
          pause() { this.paused = true; },
          play() { this.paused = false; return Promise.resolve(); },
          load() {},
          removeAttribute(name) { this[name] = ''; }
        };
        if (tag === 'video') createdVideos.push(node);
        return node;
      }
    },
    localStorage: { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)) },
    URLSearchParams,
    setTimeout, clearTimeout,
    api,
    icon: () => '', escapeHtml: String, bytes: String, duration: String, toast() {},
    parseTagInput, mergeTags, tagLabel, computeFrameFeatures, mergeFrameFeatures
  };
  runInNewContext(source + '\nthis.factory=setupTriage;', sandbox);
  let refreshed = 0;
  const triage = sandbox.factory({
    getGroups: () => groups,
    getTags: () => [{ tag: '风景', count: 2 }],
    getCurrentFilter: () => ({}),
    refresh: async () => { refreshed++; }
  });
  return { triage, el, apiCalls, createdVideos, videos, get refreshed() { return refreshed; } };
}

test('triage.js 支持数字键归类、Z 撤销与 Shift+1 连带相似项批量归类', async () => {
  const f = triageFixture();
  await f.triage.open();
  await new Promise(r => setImmediate(r));

  assert.match(f.el('triage-groups').innerHTML, /旅行/);
  assert.equal(f.el('triage-title').textContent, '视频一');
  assert.match(f.el('triage-similar-list').innerHTML, /视频二/);

  const key = (props) => {
    const evt = { ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, target: { closest: () => null }, preventDefault() {}, ...props };
    for (const fn of f.el('triage-dialog').listeners.keydown ?? []) fn(evt);
  };

  // 输入框内不触发数字快捷键，按 Escape 失焦
  let blurred = false;
  for (const fn of f.el('triage-dialog').listeners.keydown ?? []) {
    fn({ key: '1', code: 'Digit1', target: { closest: () => ({}), blur() { blurred = true; } }, preventDefault() {} });
  }
  assert.equal(f.apiCalls.filter(c => c.path === '/api/triage/assign').length, 0);
  for (const fn of f.el('triage-dialog').listeners.keydown ?? []) {
    fn({ key: 'Escape', target: { closest: () => ({}), blur() { blurred = true; } }, preventDefault() {} });
  }
  assert.equal(blurred, true);

  // 按 1 归入第一个分组，再按 Z 撤销回退
  key({ key: '1', code: 'Digit1' });
  await new Promise(r => setImmediate(r));
  let assignCall = f.apiCalls.find(c => c.path === '/api/triage/assign');
  assert.deepEqual([...assignCall.body.ids], ['v1']);
  assert.equal(assignCall.body.groupId, 'g1');
  assert.equal(f.el('triage-title').textContent, '视频二（相似）');

  key({ key: 'z', code: 'KeyZ' });
  await new Promise(r => setImmediate(r));
  assert.equal(f.apiCalls.some(c => c.path === '/api/triage/restore'), true);
  assert.equal(f.el('triage-title').textContent, '视频一');

  // Shift+1（key 常为 '!'，依靠 code === 'Digit1'）连带相似视频一起归入 g1
  key({ key: '!', code: 'Digit1', shiftKey: true });
  await new Promise(r => setImmediate(r));
  const batchCall = f.apiCalls.filter(c => c.path === '/api/triage/assign').at(-1);
  assert.deepEqual([...batchCall.body.ids].sort(), ['v1', 'v2']);
  assert.equal(f.el('triage-title').textContent, '视频三');

  // V 切换四格/单画面并释放旧 video，关闭弹层后触发 refresh
  const beforeCount = f.createdVideos.length;
  key({ key: 'v', code: 'KeyV' });
  assert.equal(f.createdVideos.length, beforeCount + 1);
  f.triage.close();
  await new Promise(r => setImmediate(r));
  assert.equal(f.refreshed, 1);
});

test('triage.js 聚类页支持取消勾选个别项后整簇归入', async () => {
  const f = triageFixture();
  await f.triage.open({ tab: 'clusters' });
  await new Promise(r => setImmediate(r));

  assert.match(f.el('triage-cluster-list').innerHTML, /cluster-1/);
  f.el('triage-cluster-list')._clusterBoxes = {
    'cluster-1': [
      { value: 'v1', checked: true },
      { value: 'v2', checked: false }
    ]
  };
  await f.el('triage-cluster-list').onclick({
    target: {
      closest: sel => sel === '[data-cluster-apply]' ? { dataset: { clusterApply: 'cluster-1' } } : null
    }
  });
  const call = f.apiCalls.find(c => c.path === '/api/triage/assign');
  assert.deepEqual([...call.body.ids], ['v1']);
  assert.equal(call.body.groupId, 'g1');
});

test('styles.css 包含整理弹窗与极速分拣 Obsidian Cinema 主题规则', () => {
  const styles = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
  assert.match(styles, /\.library-alert\{[^}]*rgba\(229,193,133/);
  assert.match(styles, /\.classification-counts strong\{color:var\(--accent\)\}/);
  assert.match(styles, /\.triage-dialog\{[^}]*rgba\(14,14,20/);
  assert.match(styles, /\.triage-tab\[aria-selected="true"\][\s\S]*rgba\(229,193,133/);
});

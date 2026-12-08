import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, renameSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { openStore } from '../src/store.mjs';
import { createApp } from '../src/server.mjs';
import { createPaginationRenderer } from '../public/pagination.js';
import { parseTagInput, mergeTags, suggestedTags, tagLabel, fillTagSuggestions, MAX_TAG_LENGTH } from '../public/tags.js';

function storeFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'batch2-store-'));
  const store = openStore(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, store };
}

function addVideo(store, meta = {}, content = 'test') {
  const v = store.beginVideo({ originalName: 'demo.mp4', expectedSize: Buffer.byteLength(content), ...meta });
  writeFileSync(store.tempPath(v.id), content);
  renameSync(store.tempPath(v.id), store.videoPath(v.id));
  return store.completeUpload(v.id);
}

test('store.list 支持方向筛选、大小写不敏感精确标签筛选和按体积排序', t => {
  const { store } = storeFixture(t);
  const v1 = addVideo(store, { title: '竖屏小', tags: ['Travel', '夜景'] }, 'a');
  store.updateVideo(v1.id, { width: 720, height: 1280 });
  const v2 = addVideo(store, { title: '横屏大', tags: ['traveler'] }, 'abcdefghij');
  store.updateVideo(v2.id, { width: 1920, height: 1080 });
  const v3 = addVideo(store, { title: '横屏中', tags: ['travel'] }, 'abcde');
  store.updateVideo(v3.id, { width: 1280, height: 720 });
  addVideo(store, { title: '未识别尺寸', tags: ['其他'] }, 'abc');

  assert.deepEqual(store.list({ orientation: 'portrait' }).items.map(x => x.id), [v1.id]);
  assert.deepEqual(store.list({ orientation: 'landscape', sort: 'size' }).items.map(x => x.id), [v2.id, v3.id]);
  // 精确匹配 tag，不应把 traveler 误匹配进 travel
  assert.deepEqual(store.list({ tag: 'TRAVEL' }).items.map(x => x.id).sort(), [v1.id, v3.id].sort());
  assert.deepEqual(store.list({ sort: 'size' }).items.map(x => x.id), [v2.id, v3.id, v4Id(store), v1.id]);
  assert.equal(store.list({ sort: 'random' }).items.length, 4);

  function v4Id(s) {
    return s.list({}).items.find(x => x.title === '未识别尺寸').id;
  }
});

test('store.favoriteVideos 与 addTagsToVideos 支持批量操作与原子校验', t => {
  const { store } = storeFixture(t);
  const v1 = addVideo(store, { title: '一', tags: ['旅行'] });
  const v2 = addVideo(store, { title: '二', tags: ['美食', 'TRAVEL'] });

  const favRes = store.favoriteVideos([v1.id, v2.id], true);
  assert.equal(favRes.updated, 2);
  assert.equal(store.getVideo(v1.id).favorite, true);
  assert.equal(store.getVideo(v2.id).favorite, true);

  store.favoriteVideos([v1.id], false);
  assert.equal(store.getVideo(v1.id).favorite, false);
  assert.equal(store.getVideo(v2.id).favorite, true);

  const tagRes = store.addTagsToVideos([v1.id, v2.id], ['travel', '精选']);
  assert.equal(tagRes.updated, 2);
  assert.deepEqual(store.getVideo(v1.id).tags, ['旅行', 'travel', '精选']);
  // v2 已有 TRAVEL，忽略大小写去重并保留原有大小写
  assert.deepEqual(store.getVideo(v2.id).tags, ['美食', 'TRAVEL', '精选']);

  // 超出 50 个标签上限时整批回滚
  const fullTags = Array.from({ length: 50 }, (_, i) => `t${i}`);
  store.updateVideo(v1.id, { tags: fullTags });
  assert.throws(() => store.addTagsToVideos([v1.id, v2.id], ['溢出']), err => err.status === 400);
  assert.deepEqual(store.getVideo(v2.id).tags, ['美食', 'TRAVEL', '精选']);
  assert.throws(() => store.favoriteVideos([], true), err => err.status === 400);
  assert.throws(() => store.addTagsToVideos([v1.id], []), err => err.status === 400);
});

test('HTTP 接口支持 /api/videos 筛选排序与批量收藏、批量打标签', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'batch2-http-'));
  const app = createApp({ dataDir: dir, port: 0, host: '127.0.0.1' });
  await app.start();
  t.after(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }); });

  const home = await fetch(app.origin);
  const cookie = home.headers.get('set-cookie').split(';')[0];
  const session = await (await fetch(`${app.origin}/api/session`, { headers: { cookie } })).json();
  const headers = { cookie, origin: app.origin, 'content-type': 'application/json', 'x-library-token': session.token };

  async function upload(title, bytesText, tags, dims) {
    const createRes = await fetch(`${app.origin}/api/videos`, {
      method: 'POST', headers, body: JSON.stringify({ originalName: `${title}.mp4`, title, expectedSize: bytesText.length, tags })
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    const putRes = await fetch(`${app.origin}/api/videos/${created.id}/file`, {
      method: 'PUT', headers: { cookie, origin: app.origin, 'content-type': 'application/octet-stream', 'x-library-token': session.token }, body: bytesText
    });
    assert.equal(putRes.status, 200);
    const patchRes = await fetch(`${app.origin}/api/videos/${created.id}`, {
      method: 'PATCH', headers, body: JSON.stringify(dims)
    });
    assert.equal(patchRes.status, 200);
    return created.id;
  }

  const idA = await upload('竖屏A', '12', ['旅行'], { width: 540, height: 960 });
  const idB = await upload('横屏B', '123456', ['城市'], { width: 1280, height: 720 });

  const portrait = await (await fetch(`${app.origin}/api/videos?orientation=portrait`, { headers: { cookie } })).json();
  assert.deepEqual(portrait.items.map(x => x.id), [idA]);

  const bySize = await (await fetch(`${app.origin}/api/videos?sort=size`, { headers: { cookie } })).json();
  assert.deepEqual(bySize.items.map(x => x.id), [idB, idA]);

  const favRes = await fetch(`${app.origin}/api/videos/favorite`, {
    method: 'POST', headers, body: JSON.stringify({ ids: [idA, idB], favorite: true })
  });
  assert.equal(favRes.status, 200);
  const favList = await (await fetch(`${app.origin}/api/videos?view=favorites`, { headers: { cookie } })).json();
  assert.equal(favList.total, 2);

  const tagRes = await fetch(`${app.origin}/api/videos/tags`, {
    method: 'POST', headers, body: JSON.stringify({ ids: [idA], tags: ['精选'] })
  });
  assert.equal(tagRes.status, 200);
  const tagged = await (await fetch(`${app.origin}/api/videos?tag=${encodeURIComponent('精选')}`, { headers: { cookie } })).json();
  assert.deepEqual(tagged.items.map(x => x.id), [idA]);
});

test('pagination.js 渲染上一页/下一页按钮并保持单页禁用无越界 data-page', () => {
  const render = createPaginationRenderer();
  const single = render({ page: 1, pages: 1 });
  assert.match(single, /pagination-prev" disabled/);
  assert.match(single, /pagination-next" disabled/);
  assert.equal(/data-page="0"/.test(single), false);
  assert.equal(/data-page="2"/.test(single), false);

  const middle = render({ page: 3, pages: 5 });
  assert.match(middle, /pagination-prev" data-page="2"/);
  assert.match(middle, /pagination-next" data-page="4"/);
});

function fakeElement(ownerDocument) {
  const children = [], queries = new Map(), classes = new Set(), attrs = new Map();
  return {
    children, ownerDocument, value: '', textContent: '', innerHTML: '', className: '',
    hidden: false, disabled: false, checked: false, style: {}, dataset: {}, files: [], open: false,
    classList: {
      toggle(c, force) { const next = force === undefined ? !classes.has(c) : Boolean(force); if (next) classes.add(c); else classes.delete(c); return next; },
      add(c) { classes.add(c); },
      remove(c) { classes.delete(c); },
      contains(c) { return classes.has(c); }
    },
    append(...nodes) { children.push(...nodes); },
    remove() {},
    focus() { ownerDocument.activeElement = this; },
    select() {},
    click() {},
    showModal() { this.open = true; },
    close() { this.open = false; },
    querySelector(selector) { if (!queries.has(selector)) queries.set(selector, fakeElement(ownerDocument)); return queries.get(selector); },
    querySelectorAll() { return []; },
    addEventListener() {},
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 100, height: 40 }; }
  };
}

function runBatch2App({ search = '', apiImpl } = {}) {
  const elements = new Map(), historyCalls = [], docListeners = {}, winListeners = {};
  const body = fakeElement(null);
  const document = {
    body,
    activeElement: null,
    getElementById(id) { if (!elements.has(id)) elements.set(id, fakeElement(document)); return elements.get(id); },
    createElement() { return fakeElement(document); },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener(name, fn) { (docListeners[name] ??= []).push(fn); }
  };
  body.ownerDocument = document;
  const location = { pathname: '/', search };
  const history = {
    pushState(_s, _t, url) { historyCalls.push(['push', url]); const qIdx = url.indexOf('?'); location.search = qIdx >= 0 ? url.slice(qIdx) : ''; },
    replaceState(_s, _t, url) { historyCalls.push(['replace', url]); const qIdx = url.indexOf('?'); location.search = qIdx >= 0 ? url.slice(qIdx) : ''; }
  };
  const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8')
    .replace(/^import .*;\s*$/gm, '')
    .replace(/^start\(\)\.catch\(report\);\s*$/m, '');
  const sandbox = {
    document,
    window: {
      scrollY: 0, innerWidth: 1440, innerHeight: 900, location, history,
      addEventListener(name, fn) { (winListeners[name] ??= []).push(fn); },
      scrollTo() {}
    },
    localStorage: { getItem: () => null, setItem() {} },
    URLSearchParams, AbortController, setTimeout, clearTimeout,
    api: apiImpl || (async () => ({ items: [], total: 0, page: 1, pages: 1 })),
    initSession: async () => {},
    fillIcons() {}, icon: () => '', escapeHtml: String, bytes: n => `${n} B`, duration: () => '0:10', toast() {},
    setupUploads() {}, extractPreview: async () => ({}), setupPlayer: () => ({ open() {} }), attachPreviews() {}, stopPreview() {},
    setupCoverPicker: () => ({ reset() {}, get cover() { return null; }, get busy() { return false; } }),
    setupReel: () => ({ open() {}, close() {} }),
    isLanSession: () => false,
    createPaginationRenderer, parseTagInput, mergeTags, suggestedTags, tagLabel, fillTagSuggestions, MAX_TAG_LENGTH
  };
  runInNewContext(source + '\nglobalThis.__probe=()=>({state,refresh,readUrlState,goToPage,applySelectionToggle});', sandbox);
  return { probe: sandbox.__probe(), document, element: id => elements.get(id), historyCalls, location, docListeners, winListeners };
}

test('app.js 支持地址栏状态恢复与同步、筛选条切换重置、Shift 连选、批量收藏/打标签及键盘翻页', async () => {
  const calls = [];
  const items = [
    { id: 'v1', title: '1', groupId: null, size: 10, duration: 10, progress: 0, favorite: false, state: 'ready', missing: false, tags: ['旅行'] },
    { id: 'v2', title: '2', groupId: null, size: 20, duration: 10, progress: 0, favorite: false, state: 'ready', missing: false, tags: [] },
    { id: 'v3', title: '3', groupId: null, size: 30, duration: 10, progress: 0, favorite: false, state: 'ready', missing: false, tags: [] }
  ];
  const f = runBatch2App({
    search: '?orientation=portrait&tag=%E6%97%85%E8%A1%8C&sort=size&page=2',
    apiImpl: async (path, method, body) => {
      calls.push({ path, method, body });
      if (path === '/api/library') return { stats: { total: 3, favorites: 0, ungrouped: 3, bytes: 60 }, groups: [], tags: [{ tag: '旅行', count: 1 }], warnings: [] };
      if (path.startsWith('/api/videos?')) return { items, total: 3, page: 2, pages: 3 };
      return { ok: true };
    }
  });

  f.probe.readUrlState();
  assert.equal(f.probe.state.orientation, 'portrait');
  assert.equal(f.probe.state.tag, '旅行');
  assert.equal(f.probe.state.sort, 'size');
  assert.equal(f.probe.state.page, 2);

  await f.probe.refresh({ syncUrl: false });
  assert.equal(f.element('filter-reset').hidden, false);
  assert.match(f.element('tag-filter-list').innerHTML, /data-filter-tag="旅行" aria-pressed="true"/);

  // 键盘 [ / ] 翻页
  for (const fn of f.docListeners.keydown) fn({ key: ']', target: { closest: () => null }, preventDefault() {} });
  await new Promise(r => setTimeout(r, 10));
  assert.equal(f.probe.state.page, 3);
  assert.ok(f.historyCalls.some(c => c[0] === 'push' && c[1].includes('page=3')));

  // Shift 连选 v1 -> v3
  f.probe.state.selecting = true;
  f.probe.applySelectionToggle('v1', true, false);
  f.probe.applySelectionToggle('v3', true, true);
  assert.deepEqual([...f.probe.state.selected], ['v1', 'v2', 'v3']);

  // 批量收藏 & 批量加标签
  await f.element('favorite-selected').onclick();
  const favCall = calls.find(c => c.path === '/api/videos/favorite' && c.method === 'POST');
  assert.equal(favCall?.body?.favorite, true);
  assert.equal(favCall?.body?.ids?.length, 3);

  f.probe.applySelectionToggle('v1', true, false);
  f.element('tag-selected').onclick();
  assert.equal(f.element('batch-tag-dialog').open, true);
  f.element('batch-tag-input').value = '精选，夜景';
  await f.element('batch-tag-form').onsubmit({ preventDefault() {} });
  const tagCall = calls.find(c => c.path === '/api/videos/tags' && c.method === 'POST');
  assert.equal(tagCall?.body?.ids?.[0], 'v1');
  assert.equal(tagCall?.body?.tags?.join(','), '精选,夜景');

  // 清除筛选
  await f.element('filter-reset').onclick();
  assert.equal(f.probe.state.orientation, '');
  assert.equal(f.probe.state.tag, '');
  assert.equal(f.probe.state.q, '');
});

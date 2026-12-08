import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync, writeFileSync, renameSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { webcrypto } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../src/store.mjs';
import { aspectOf, applyJustifiedLayout } from '../public/image-layout.js';

function makeReelFixture(items) {
  const TAG = /<([a-z0-9-]+)([^>]*)>|<\/([a-z0-9-]+)>/gi;
  const ATTRIBUTE = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:="([^"]*)")?/g;
  class ClassList {
    constructor(node) { this.node = node; this.tokens = new Set(); }
    add(...n) { for (const x of n) if (x) this.tokens.add(x); this.node._sync(); }
    remove(...n) { for (const x of n) this.tokens.delete(x); this.node._sync(); }
    toggle(n, f) { const on = f === undefined ? !this.tokens.has(n) : Boolean(f); on ? this.add(n) : this.remove(n); return on; }
    contains(n) { return this.tokens.has(n); }
  }
  class Element {
    constructor(tag) {
      this.tagName = tag.toUpperCase(); this.children = []; this.parent = null;
      this.attributes = {}; this.dataset = {}; this.listeners = new Map();
      this.style = { setProperty() {}, removeProperty() {} };
      this.classList = new ClassList(this); this._className = ''; this._text = ''; this._html = '';
      this.disabled = false; this.open = false; this.clientHeight = 800; this.scrollTop = 0; this.scrollHeight = 800;
    }
    _sync() { this._className = [...this.classList.tokens].join(' '); }
    set className(v) { this.classList.tokens.clear(); for (const t of String(v).split(/\s+/).filter(Boolean)) this.classList.tokens.add(t); this._sync(); }
    get className() { return this._className; }
    set textContent(v) { this._text = String(v ?? ''); }
    get textContent() { return this._text; }
    set innerHTML(markup) {
      this._html = String(markup ?? ''); this.children = [];
      const pattern = new RegExp(TAG.source, 'g'); let m;
      while ((m = pattern.exec(this._html))) {
        if (m[3]) continue;
        const node = createNode(m[1], this.ownerDocument);
        const attr = new RegExp(ATTRIBUTE.source, 'g'); let f;
        while ((f = attr.exec(m[2]))) node.setAttribute(f[1], f[2] ?? '');
        node.parent = this; this.children.push(node);
      }
    }
    get innerHTML() { return this._html; }
    setAttribute(n, v = '') {
      this.attributes[n] = String(v);
      if (n === 'class') { this.classList.tokens.clear(); String(v).split(/\s+/).filter(Boolean).forEach(t => this.classList.add(t)); }
    }
    getAttribute(n) { return n in this.attributes ? this.attributes[n] : null; }
    removeAttribute(n) { delete this.attributes[n]; }
    append(...nodes) { for (const node of nodes) { node.parent = this; this.children.push(node); } }
    replaceChildren(...nodes) { this.children = []; this._html = ''; this.append(...nodes); }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter(x => x !== this); this.parent = null; }
    descendants() { return this.children.flatMap(c => [c, ...c.descendants()]); }
    matches(sel) {
      if (sel.startsWith('#')) return this.attributes.id === sel.slice(1);
      if (sel.startsWith('.')) return this.classList.contains(sel.slice(1));
      return this.tagName === sel.toUpperCase();
    }
    closest(sel) { let n = this; while (n) { if (n.matches(sel)) return n; n = n.parent; } return null; }
    querySelectorAll(sel) { return this.descendants().filter(n => n.matches(sel)); }
    querySelector(sel) {
      if (sel.includes('>')) return this.descendants().find(n => n.tagName === 'SPAN') ?? new Element('span');
      return this.querySelectorAll(sel)[0] ?? null;
    }
    addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(fn); }
    removeEventListener(type, fn) { this.listeners.set(type, (this.listeners.get(type) ?? []).filter(x => x !== fn)); }
    async fire(type, e = {}) { for (const fn of [...this.listeners.get(type) ?? []]) await fn({ type, target: this, preventDefault() {}, stopPropagation() {}, ...e }); }
    getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
    focus() {}
    contains(node) { return node === this || this.descendants().includes(node); }
    scrollIntoView() {}
    showModal() { this.open = true; }
    close() { this.open = false; void this.fire('close'); }
  }
  const createdVideos = [];
  class FakeVideo extends Element {
    constructor() {
      super('video');
      this.muted = false; this.defaultMuted = false; this.paused = true;
      this.currentTime = 0; this.duration = 10; this.loadCalls = 0; this._src = '';
      createdVideos.push(this);
    }
    play() { this.paused = false; return Promise.resolve(); }
    pause() { this.paused = true; }
    load() { this.loadCalls++; }
    removeAttribute(n) { super.removeAttribute(n); if (n === 'src') this._src = ''; }
    get src() { return this._src; }
    set src(v) { this._src = String(v); this.attributes.src = this._src; }
  }
  function createNode(tag, doc) {
    const node = tag.toLowerCase() === 'video' ? new FakeVideo() : new Element(tag);
    node.ownerDocument = doc;
    return node;
  }
  const document = {
    body: new Element('body'), documentElement: new Element('html'),
    createElement: tag => createNode(tag, document),
    querySelector: sel => document.body.querySelector(sel),
    querySelectorAll: sel => document.body.querySelectorAll(sel),
    activeElement: null,
    addEventListener() {}
  };
  const source = readFileSync(new URL('../public/reel.js', import.meta.url), 'utf8')
    .replace(/^import .*;\s*$/gm, '')
    .replace(/^export function /m, 'function ');
  const sandbox = {
    document, queueMicrotask, URLSearchParams,
    window: { innerHeight: 900, matchMedia: () => ({ matches: true }), addEventListener() {}, removeEventListener() {} },
    localStorage: { getItem: () => null, setItem() {} },
    Image: class { set src(_) {} },
    IntersectionObserver: class { observe() {} unobserve() {} },
    ResizeObserver: class { observe() {} },
    setTimeout, clearTimeout, setInterval: (...a) => { const t = setInterval(...a); t.unref(); return t; }, clearInterval,
    api: async () => ({ items, pages: 1 }),
    icon: () => '<svg></svg>',
    escapeHtml: String
  };
  runInNewContext(source, sandbox);
  const reel = sandbox.setupReel({ refresh() {}, orientation: 'portrait' });
  const track = document.body.querySelector('#reel-track');
  return { reel, track, createdVideos };
}

test('reel.js 在滑动时限制已加载解码器数量，关闭时释放全部视频资源并清空 DOM', async () => {
  const items = Array.from({ length: 6 }, (_, i) => ({ id: `v${i}`, title: `视频 ${i}`, state: 'ready', width: 900, height: 1600 }));
  const f = makeReelFixture(items);
  await f.reel.open();

  // 构造全部 6 屏并逐个加载激活到第 5 屏（下标 4）
  for (let i = 0; i < 6; i++) {
    const slide = f.track.children[i] ?? f.reel._test.buildSlide(items[i]);
    if (!slide.parent) f.track.append(slide);
    f.reel._test.loadVideo(slide);
  }
  f.reel._test.activate(f.track.children[4]);

  const loadedCount = f.track.children.filter(s => s.querySelector('video').dataset.loaded === '1').length;
  assert.ok(loadedCount <= 3, `KEEP_RANGE=1 最多保留当前及前后各 1 屏，实际 ${loadedCount}`);
  assert.equal(f.track.children[0].querySelector('video').src, '');
  assert.equal(f.track.children[1].querySelector('video').src, '');
  assert.equal(f.track.children[2].querySelector('video').src, '');

  f.reel.close();
  assert.equal(f.track.children.length, 0, '关闭后应清空轨道 DOM');
  assert.ok(f.createdVideos.length >= 6);
  for (const video of f.createdVideos) {
    assert.equal(video.src, '', '关闭后每个 video 都应释放 src');
    assert.ok(video.loadCalls >= 1, '关闭后应调用 load() 触发浏览器释放解码器');
  }
});

test('image-gallery.js 隐藏胶片条延迟加载缩略图，展开时填充 src 并支持事件委托点击', async () => {
  const elements = new Map();
  const opened = [];
  const el = id => {
    if (!elements.has(id)) {
      elements.set(id, {
        id, value: id === 'sort' ? 'newest' : '', textContent: '', innerHTML: '',
        hidden: id === 'lb-filmstrip', disabled: false, style: {}, dataset: {},
        classList: { toggle() {}, add() {}, remove() {} },
        querySelectorAll() { return []; }, querySelector() { return null; },
        insertAdjacentHTML(pos, html) { this.innerHTML += html; },
        replaceChildren(...nodes) { if (!nodes.length) this.innerHTML = ''; }, append() {}, showModal() {}, close() {}, observe() {},
        getBoundingClientRect() { return { top: 0, left: 0, right: 0, bottom: 0 }; }
      });
    }
    return elements.get(id);
  };
  let toggleCallback = null;
  const source = readFileSync(new URL('../public/image-gallery.js', import.meta.url), 'utf8')
    .replace(/^import .*;\s*$/gm, '')
    .replace(/export function /g, 'function ')
    .split('\ninitSession().then')[0];
  const sandbox = {
    document: { getElementById: el, addEventListener() {}, querySelector: () => null },
    window: { addEventListener() {}, innerWidth: 1600 },
    URLSearchParams, escapeHtml: String, bytes: String, toast() {},
    clearTimeout() {}, setTimeout, cancelAnimationFrame() {}, requestAnimationFrame: f => f(),
    ResizeObserver: undefined, IntersectionObserver: undefined,
    createImageViewer: ({ onFilmstripToggle }) => {
      toggleCallback = onFilmstripToggle;
      return {
        current: null, loading: false, isOpen: false, neighbors: null,
        open(row) { opened.push(row.id); this.isOpen = true; this.current = row; return Promise.resolve(true); },
        setNeighbors() {}, close() {}, dismissFailure() {}, clear() {}
      };
    },
    api: async path => {
      if (path === '/api/image-library') return { stats: { total: 1, bytes: 10 }, warnings: [] };
      return { items: [{ id: 'img1', title: 'Pic', state: 'ready', thumbType: 'image/jpeg', thumbVersion: 2 }], total: 1, page: 1, pages: 1, limit: 60 };
    },
    aspectOf, applyJustifiedLayout
  };
  runInNewContext(source + '\nthis.factory=setupImageGallery;', sandbox);
  el('density-controls').querySelectorAll = () => [];
  const gallery = sandbox.factory();
  await gallery.refresh(false);

  const filmHtml = el('lb-filmstrip').innerHTML;
  assert.match(filmHtml, /data-src="\/image-thumbnails\/img1\?v=2"/);
  assert.doesNotMatch(filmHtml, /\ssrc="\/image-thumbnails\//);

  // 模拟展开胶片条时将 data-src 转为 src
  const fakeImg = {
    dataset: { src: '/image-thumbnails/img1?v=2' },
    src: '',
    removed: [],
    removeAttribute(name) { this.removed.push(name); delete this.dataset.src; }
  };
  el('lb-filmstrip').querySelectorAll = sel => sel === 'img[data-src]' ? [fakeImg] : [];
  el('lb-filmstrip').hidden = false;
  toggleCallback(true);
  assert.equal(fakeImg.src, '/image-thumbnails/img1?v=2');
  assert.deepEqual(fakeImg.removed, ['data-src']);

  // 验证事件委托可触发选图
  el('thumbnails').onclick({ target: { closest: sel => sel === '[data-image]' ? { dataset: { image: 'img1' } } : null } });
  el('lb-filmstrip').onclick({ target: { closest: sel => sel === '[data-film]' ? { dataset: { film: 'img1' } } : null } });
  assert.deepEqual(opened, ['img1', 'img1']);
});

test('upload.js 完成/跳过/取消后保留名称和大小展示，失败保留 File 用于重试', async () => {
  const elements = new Map(), requests = [];
  const el = id => {
    if (!elements.has(id)) {
      elements.set(id, {
        value: '', textContent: '', innerHTML: '', hidden: false, open: false, style: {},
        classList: { add() {}, remove() {} },
        querySelector(sel) { return el(id + sel); },
        showModal() { this.open = true; },
        click() { this.onclick?.(); }
      });
    }
    return elements.get(id);
  };
  class XHR {
    upload = {}; status = 0; responseText = '';
    open(m, p) { this.path = p; }
    setRequestHeader() {}
    send(file) { this.file = file; requests.push(this); }
    finish(status = 200, value = {}) { this.status = status; this.responseText = JSON.stringify(status === 200 ? value : { error: '失败' }); this.onload(); }
    abort() { this.onabort(); }
  }
  const document = {
    getElementById: el, addEventListener() {},
    createElement() {
      const listeners = {};
      return {
        muted: false, playsInline: false, preload: '', duration: 0, videoWidth: 0, readyState: 2,
        addEventListener(n, fn) { listeners[n] = fn; }, removeEventListener(n) { delete listeners[n]; },
        set src(_) { queueMicrotask(() => listeners.loadedmetadata?.()); }, removeAttribute() {}, load() {}
      };
    }
  };
  const source = readFileSync(new URL('../public/upload.js', import.meta.url), 'utf8')
    .replace(/^import .*;\s*$/gm, '')
    .replace(/export (async )?function /g, (_, a) => `${a || ''}function `);
  let seq = 0;
  const sandbox = {
    document, window: { addEventListener() {} }, XMLHttpRequest: XHR, crypto: webcrypto,
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    setTimeout, clearTimeout, queueMicrotask,
    bytes: n => `${n} B`, escapeHtml: String, icon: () => '', toast() {}, authHeaders: () => ({}),
    api: async (p, m) => (m === 'POST' ? { id: String(++seq) } : {})
  };
  runInNewContext(source + '\nextractPreview=async()=>({duration:3,width:320,height:180,cover:null});this.factory=setupUploads;', sandbox);
  const uploads = sandbox.factory({ currentGroup: () => '', refresh: async () => {} });
  const tick = () => new Promise(r => setImmediate(r));

  let nameReads = 0, sizeReads = 0;
  const trackedFile = (name, size) => ({
    get name() { nameReads++; return name; },
    get size() { sizeReads++; return size; }
  });
  const failFile = { name: 'fail.mp4', size: 200 };
  uploads.addFiles([trackedFile('done.mp4', 100), trackedFile('dup.mp4', 150), trackedFile('cancel.mp4', 300)]);
  await tick();
  // 第 3 个仍在队列中，点击取消后直接释放并不影响汇总大小
  el('upload-list').onclick({ target: { closest: sel => sel === '[data-cancel]' ? { dataset: { cancel: requests.length ? el('upload-list').innerHTML.match(/data-cancel="([^"]+)"/g).at(-1).slice(13, -1) : '' } } : null } });
  requests[0].finish(200, {});
  requests[1].finish(200, { duplicate: true, existing: { title: '原片' } });
  await tick(); await tick();

  const readsAtTerminal = nameReads + sizeReads;
  assert.match(el('upload-summary').textContent, /已保存 1.*重复跳过 1.*已取消 1/);
  assert.match(el('upload-list').innerHTML, /100 B/);
  assert.match(el('upload-list').innerHTML, /150 B/);

  // 失败后再加入并触发重新 render，已终态任务的 File 引用不再被读取
  uploads.addFiles([failFile]);
  await tick();
  assert.equal(nameReads + sizeReads, readsAtTerminal, '终态任务应已缓存 name/size 并释放 File 引用');
  requests[2].finish(500);
  await tick(); await tick();
  el('retry-failed').click();
  await tick();
  assert.equal(requests[3].file, failFile, '失败任务应保留 File 供重试');
  requests[3].finish(200, {});
  await tick(); await tick();
  assert.match(el('upload-summary').textContent, /已保存 2/);
});

test('store 与 images 去重按文件大小预过滤且限制 SQLite cache_size', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mem-opt-store-'));
  try {
    const store = openStore(dir);
    try {
      const v1 = store.beginVideo({ originalName: 'a.mp4', expectedSize: 4 });
      writeFileSync(store.videoPath(v1.id), 'aaaa');
      store.completeUpload(v1.id);

      const v2 = store.beginVideo({ originalName: 'b.mp4', expectedSize: 5 });
      writeFileSync(store.videoPath(v2.id), 'bbbbb');
      store.completeUpload(v2.id);

      const v3 = store.beginVideo({ originalName: 'c.mp4', expectedSize: 4 });
      writeFileSync(store.videoPath(v3.id), 'aaaa');
      const v3Hash = createHash('sha256').update('aaaa').digest('hex');
      const res = store.completeUpload(v3.id, v3Hash, true);
      assert.equal(res.duplicate, true);
      assert.equal(res.existing.id, v1.id);

      // 验证不同大小的 v2 未被查重读盘计算 contentHash
      assert.equal(store.getVideo(v2.id).contentHash, null);

      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=', 'base64');
      const pngBigger = Buffer.concat([png, Buffer.from([0])]);
      const i1 = store.images.begin({ originalName: '1.png', expectedSize: png.length });
      writeFileSync(store.images.filePath(i1.id), png);
      store.images.completeUpload(i1.id);

      const i2 = store.images.begin({ originalName: '2.png', expectedSize: pngBigger.length });
      writeFileSync(store.images.filePath(i2.id), pngBigger);
      store.images.completeUpload(i2.id);

      const i3 = store.images.begin({ originalName: '3.png', expectedSize: png.length });
      writeFileSync(store.images.filePath(i3.id), png);
      const imgRes = store.images.completeUpload(i3.id, createHash('sha256').update(png).digest('hex'), true);
      assert.equal(imgRes.duplicate, true);
      assert.equal(imgRes.existing.id, i1.id);
      assert.equal(store.images.get(i2.id).contentHash, null);
    } finally {
      store.close();
    }
    const db = new DatabaseSync(join(dir, 'library.sqlite'));
    try {
      assert.match(readFileSync(new URL('../src/store.mjs', import.meta.url), 'utf8'), /PRAGMA cache_size=-8000/);
      assert.ok(db.prepare('PRAGMA integrity_check').get());
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

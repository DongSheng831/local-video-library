import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

function playerFixture({ savedRate, savedAuto, savedLoop } = {}) {
  const elements = new Map(), storage = new Map(), tagClicks = [];
  if (savedRate !== undefined) storage.set('yingku.player.rate', String(savedRate));
  if (savedAuto !== undefined) storage.set('yingku.player.autoNext', savedAuto ? '1' : '0');
  if (savedLoop !== undefined) storage.set('yingku.player.loop', savedLoop ? '1' : '0');

  function makeEl(id) {
    if (!elements.has(id)) {
      const classes = new Set(), attrs = new Map(), listeners = {};
      elements.set(id, {
        id, open: false, value: '1', currentTime: 20, duration: 100, volume: 0.5, muted: false, loop: false,
        paused: false, ended: false, playbackRate: 1, src: '', textContent: '', innerHTML: '',
        classList: {
          add(c) { classes.add(c); }, remove(c) { classes.delete(c); },
          toggle(c, f) { const on = f === undefined ? !classes.has(c) : Boolean(f); on ? classes.add(c) : classes.delete(c); return on; },
          contains(c) { return classes.has(c); }
        },
        listeners,
        addEventListener(k, fn) { (listeners[k] ??= []).push(fn); },
        setAttribute(k, v) { attrs.set(k, String(v)); },
        getAttribute(k) { return attrs.get(k) ?? null; },
        querySelector() { return makeEl(id + '-child'); },
        showModal() { this.open = true; },
        close() { this.open = false; for (const fn of listeners.close ?? []) fn(); },
        pause() { this.paused = true; this.onpause?.(); },
        play() { this.paused = false; return Promise.resolve(); },
        load() {},
        removeAttribute(name) { this[name] = ''; }
      });
    }
    return elements.get(id);
  }

  const videos = {
    v1: { id: 'v1', title: '视频一', favorite: false, duration: 100, progress: 0, tags: ['旅行', '夜景'], size: 100, groupId: 'g1' },
    v2: { id: 'v2', title: '视频二', favorite: false, duration: 100, progress: 0, tags: [], size: 200, groupId: 'g1' }
  };
  const api = async (path, method, body) => {
    if (path.startsWith('/api/videos?')) return { items: [videos.v1, videos.v2] };
    const id = path.split('/').at(-1);
    if (method === 'PATCH') return { ...videos[id], ...body };
    return videos[id];
  };
  const source = readFileSync(new URL('../public/player.js', import.meta.url), 'utf8')
    .replace(/^import .*;\s*$/gm, '')
    .replace(/export function /g, 'function ');
  const sandbox = {
    api,
    document: { getElementById: makeEl, querySelector() { return null; }, addEventListener() {}, removeEventListener() {}, fullscreenElement: null },
    localStorage: { getItem: k => storage.has(k) ? storage.get(k) : null, setItem: (k, v) => storage.set(k, String(v)) },
    icon: () => '', escapeHtml: String, duration: String, bytes: String, toast() {}, stopPreview() {},
    setTimeout, clearTimeout, matchMedia: () => ({ matches: false })
  };
  runInNewContext(source + '\nthis.factory=setupPlayer;', sandbox);
  const player = sandbox.factory({ refresh: async () => {}, edit() {}, onTagClick: tag => tagClicks.push(tag) });
  return { player, el: makeEl, storage, tagClicks };
}

test('player.js 支持全局快捷键、倍速记忆、上下条切换、自动连播与标签点击筛选', async () => {
  const f = playerFixture({ savedRate: '1.25', savedAuto: true });
  await f.player.open('v1');
  const video = f.el('main-video'), dialog = f.el('player-dialog');
  video.onloadedmetadata();
  assert.equal(video.playbackRate, 1.25);
  assert.equal(f.el('player-autoplay').getAttribute('aria-pressed'), 'true');
  assert.equal(f.el('player-prev').disabled, true);
  assert.equal(f.el('player-next').disabled, false);

  const key = (k, extra = {}) => {
    for (const fn of dialog.listeners.keydown ?? []) fn({ key: k, target: { closest: () => null }, preventDefault() {}, ...extra });
  };

  // K 暂停 / 播放
  key('k');
  assert.equal(video.paused, true);
  assert.equal(f.el('player-osd').textContent, '已暂停');
  key(' ');
  assert.equal(video.paused, false);

  // 左右方向键快进快退（5s / Shift 15s）
  video.currentTime = 30;
  key('ArrowRight');
  assert.equal(video.currentTime, 35);
  key('ArrowLeft', { shiftKey: true });
  assert.equal(video.currentTime, 20);

  // 上下调音量 & M 静音
  key('ArrowUp');
  assert.equal(video.volume, 0.6);
  key('m');
  assert.equal(video.muted, true);

  // ] / [ 调倍速并记忆
  key(']');
  assert.equal(video.playbackRate, 1.5);
  assert.equal(f.storage.get('yingku.player.rate'), '1.5');
  key('[');
  assert.equal(video.playbackRate, 1.25);

  // 自动连播：播完自动切到 v2
  video.ended = true;
  video.onended();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.equal(f.player.current.id, 'v2');
  assert.equal(f.el('player-prev').disabled, false);
  assert.equal(f.el('player-next').disabled, true);

  // P 切回上一条 v1
  key('p');
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.equal(f.player.current.id, 'v1');

  // 单曲循环与自动连播互斥
  f.el('player-loop').onclick();
  assert.equal(video.loop, true);
  assert.equal(f.el('player-loop').getAttribute('aria-pressed'), 'true');
  assert.equal(f.el('player-autoplay').getAttribute('aria-pressed'), 'false');

  // 点击标签关闭播放器并回调筛选
  await f.el('player-tags').onclick({ target: { closest: () => ({ dataset: { playerTag: '旅行' } }) } });
  assert.equal(dialog.open, false);
  assert.deepEqual(f.tagClicks, ['旅行']);
});

// 复用 reel-sound.test.mjs 风格的轻量 DOM 解析以验证 reel.js 的 Batch 3 能力
const TAG = /<([a-zA-Z]+)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
const ATTRIBUTE = / ([a-zA-Z-]+)(?:="([^"]*)")?/g;
function makeClassList(node) {
  const tokens = new Set();
  const sync = () => { node._className = [...tokens].join(' '); };
  return {
    tokens,
    add(...names) { names.forEach(n => n && tokens.add(n)); sync(); },
    remove(...names) { names.forEach(n => tokens.delete(n)); sync(); },
    contains(n) { return tokens.has(n); },
    toggle(n, force) { const on = force === undefined ? !tokens.has(n) : Boolean(force); on ? tokens.add(n) : tokens.delete(n); sync(); return on; }
  };
}
class FakeEl {
  constructor(tag = 'div') {
    this.tagName = String(tag).toUpperCase(); this.children = []; this.parent = null;
    this.attributes = {}; this.dataset = {}; this.style = { setProperty(k, v) { this[k] = v; }, removeProperty(k) { delete this[k]; } };
    this.listeners = new Map(); this.classList = makeClassList(this); this.className = ''; this._text = ''; this._html = ''; this.open = false;
  }
  set className(v) { this.classList.tokens.clear(); String(v ?? '').split(/\s+/).filter(Boolean).forEach(t => this.classList.tokens.add(t)); this._className = [...this.classList.tokens].join(' '); }
  get className() { return this._className; }
  set textContent(v) { this._text = String(v ?? ''); }
  get textContent() { return this._text; }
  set innerHTML(markup) {
    this._html = String(markup ?? ''); this.children = [];
    const p = new RegExp(TAG.source, 'g'); let m;
    while ((m = p.exec(this._html))) {
      const node = this.tagName === 'BODY' || this.ownerDocument ? (m[1].toLowerCase() === 'video' ? new FakeVideo() : new FakeEl(m[1])) : new FakeEl(m[1]);
      node.ownerDocument = this.ownerDocument;
      const a = new RegExp(ATTRIBUTE.source, 'g'); let f;
      while ((f = a.exec(m[2]))) node.setAttribute(f[1], f[2] ?? '');
      node.parent = this; this.children.push(node);
    }
  }
  get innerHTML() { return this._html; }
  setAttribute(k, v = '') { this.attributes[k] = String(v); if (k === 'class') { this.classList.tokens.clear(); String(v).split(/\s+/).filter(Boolean).forEach(t => this.classList.add(t)); } }
  getAttribute(k) { return k in this.attributes ? this.attributes[k] : null; }
  removeAttribute(k) { delete this.attributes[k]; }
  append(...nodes) { for (const n of nodes) { n.parent = this; this.children.push(n); } }
  replaceChildren(...nodes) { this._html = ''; this.children = []; this.append(...nodes); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(x => x !== this); this.parent = null; }
  addEventListener(t, h) { (this.listeners.get(t) ?? this.listeners.set(t, []).get(t)).push(h); }
  removeEventListener(t, h) { this.listeners.set(t, (this.listeners.get(t) ?? []).filter(fn => fn !== h)); }
  async fire(t, ev = {}) { for (const h of [...this.listeners.get(t) ?? []]) await h({ type: t, target: this, preventDefault() {}, stopPropagation() {}, ...ev }); }
  matches(sel) { if (sel.startsWith('#')) return this.attributes.id === sel.slice(1); if (sel.startsWith('.')) return this.classList.contains(sel.slice(1)); return this.tagName === sel.toUpperCase(); }
  closest(sel) { let n = this; while (n) { if (n.matches(sel)) return n; n = n.parent; } return null; }
  descendants() { return this.children.flatMap(c => [c, ...c.descendants()]); }
  querySelectorAll(sel) { return this.descendants().filter(n => n.matches(sel)); }
  querySelector(sel) { return sel.includes('>') ? (this.descendants().find(n => n.tagName === 'SPAN') ?? new FakeEl('span')) : (this.querySelectorAll(sel)[0] ?? null); }
  getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
  focus() {}
  contains(n) { return n === this || this.descendants().includes(n); }
  showModal() { this.open = true; }
  close() { this.open = false; this.fire('close'); }
}
class FakeVideo extends FakeEl {
  constructor() { super('video'); this.muted = false; this.defaultMuted = false; this.paused = true; this.playbackRate = 1; this.currentTime = 5; this.duration = 30; }
  play() { this.paused = false; return Promise.resolve(); }
  pause() { this.paused = true; }
  load() {}
}

test('reel.js 支持常驻倍速切换、R 重新洗牌与 ←→ / F / L 快捷键', async () => {
  const storage = new Map(), patches = [];
  const docEvents = new FakeEl('document');
  const document = {
    body: new FakeEl('body'), documentElement: new FakeEl('html'), fullscreenElement: null, activeElement: null,
    createElement(tag) { const n = tag === 'video' ? new FakeVideo() : new FakeEl(tag); n.ownerDocument = document; return n; },
    querySelector: sel => document.body.querySelector(sel),
    querySelectorAll: sel => document.body.querySelectorAll(sel),
    addEventListener: (...args) => docEvents.addEventListener(...args)
  };
  document.body.ownerDocument = document;
  const rows = [
    { id: 'r1', title: '一', state: 'ready', width: 720, height: 1280, favorite: false },
    { id: 'r2', title: '二', state: 'ready', width: 720, height: 1280, favorite: false },
    { id: 'r3', title: '三', state: 'ready', width: 720, height: 1280, favorite: false }
  ];
  const api = async (path, method, body) => {
    if (method === 'PATCH') { patches.push({ path, body }); return { ok: true }; }
    return { items: rows, pages: 1 };
  };
  const source = readFileSync(new URL('../public/reel.js', import.meta.url), 'utf8')
    .replace(/^import .*;\s*$/gm, '')
    .replace(/^export function /m, 'function ');
  const sandbox = {
    document, queueMicrotask, URLSearchParams,
    window: { innerHeight: 900, matchMedia: () => ({ matches: false }), addEventListener() {}, removeEventListener() {} },
    localStorage: { getItem: k => storage.has(k) ? storage.get(k) : null, setItem: (k, v) => storage.set(k, String(v)) },
    Image: class { set src(_) {} }, IntersectionObserver: class { observe() {} unobserve() {} }, ResizeObserver: class { observe() {} },
    setTimeout, clearTimeout, setInterval: (...a) => { const t = setInterval(...a); t.unref(); return t; }, clearInterval,
    api, icon: () => '<svg></svg>', escapeHtml: String
  };
  runInNewContext(source, sandbox);
  const reel = sandbox.setupReel({ refresh() {} });
  const dialog = document.body.querySelector('.reel-dialog'), track = dialog.querySelector('#reel-track'), stage = dialog.querySelector('.reel-stage');
  let fsRequested = false;
  stage.requestFullscreen = async () => { fsRequested = true; document.fullscreenElement = stage; await docEvents.fire('fullscreenchange'); };
  document.exitFullscreen = async () => { document.fullscreenElement = null; await docEvents.fire('fullscreenchange'); };

  await reel.open();
  try {
    const firstId = reel._test.active.dataset.id;
    const video = reel._test.active.querySelector('video');

    // 常驻倍速切换 & 持久化
    const rateBtn = dialog.querySelector('.reel-rate');
    await rateBtn.fire('click');
    assert.equal(rateBtn.textContent, '1.25×');
    assert.equal(video.playbackRate, 1.25);
    assert.equal(storage.get('yingku.reel.rate'), '1.25');

    // ← / → 快退快进 5 秒
    video.currentTime = 10;
    await track.fire('keydown', { key: 'ArrowRight' });
    assert.equal(video.currentTime, 15);
    await track.fire('keydown', { key: 'ArrowLeft' });
    assert.equal(video.currentTime, 10);

    // L 快捷键收藏
    await track.fire('keydown', { key: 'l' });
    assert.equal(patches.at(-1)?.body?.favorite, true);

    // F 快捷键全屏
    await track.fire('keydown', { key: 'f' });
    assert.equal(fsRequested, true);

    // R 重新洗牌确保换到不同首条并沿用常驻倍速
    await track.fire('keydown', { key: 'r' });
    assert.notEqual(reel._test.active.dataset.id, firstId);
    assert.equal(reel._test.active.querySelector('video').playbackRate, 1.25);
  } finally {
    reel.close();
  }
});

test('player.js 支持头区全屏沉浸模式切换、保留队列上下条并在关闭时还原', async () => {
  const f = playerFixture();
  await f.player.open('v1', { immersive: true, queue: ['v1', 'v2'] });
  const dialog = f.el('player-dialog'), video = f.el('main-video');
  assert.equal(dialog.classList.contains('is-immersive'), true);
  assert.equal(f.el('player-immersive-bar').hidden, false);
  assert.equal(f.el('player-immersive-title').textContent, '视频一');
  video.duration = 100;
  video.onloadedmetadata();

  // 按 N 切下一条保持沉浸全屏与头区队列
  for (const fn of dialog.listeners.keydown ?? []) fn({ key: 'n', target: { closest: () => null }, preventDefault() {} });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(dialog.classList.contains('is-immersive'), true);
  assert.equal(f.el('player-immersive-title').textContent, '视频二');

  // 关闭时清理沉浸态并隐藏沉浸浮栏，常规打开不再是沉浸态
  f.el('player-immersive-close').onclick();
  assert.equal(dialog.open, false);
  assert.equal(dialog.classList.contains('is-immersive'), false);
  assert.equal(f.el('player-immersive-bar').hidden, true);

  await f.player.open('v1');
  assert.equal(dialog.classList.contains('is-immersive'), false);
  assert.equal(f.el('player-immersive-bar').hidden, true);
});

test('styles.css 与 mobile.css 包含影院播放器与刷视频 Obsidian Cinema 主题规则及触控兜底', () => {
  const styles = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
  const mobile = readFileSync(new URL('../public/mobile.css', import.meta.url), 'utf8');
  const reel = readFileSync(new URL('../public/reel.js', import.meta.url), 'utf8');
  assert.match(styles, /\.player-dialog\{[^}]*rgba\(14,14,20/);
  assert.match(styles, /\.player-dialog\.is-immersive\{[^}]*100vw/);
  assert.match(styles, /#player-favorite\.is-favorite\{[^}]*rgba\(224,108,117/);
  assert.match(styles, /\.reel-dialog \.reel-progress-fill\{[^}]*#cfa45f/);
  assert.match(styles, /\.reel-dialog \.reel-rate\.is-fast\{[^}]*#f0d29e/);
  assert.match(mobile, /#player-autoplay,\s*#player-loop,\s*#player-favorite,\s*#playback-rate\s*\{\s*min-height:\s*44px/);
  assert.match(mobile, /object-fit:\s*contain/);
  assert.match(mobile, /\.reel-dialog\s+\.reel-toolbar\s*\{[^}]*flex-direction:\s*column/);
  assert.match(mobile, /\.reel-dialog\s+\.reel-mode,\s*[\s\S]*?\.reel-dialog\s+\.reel-range-description\s*\{[^}]*display:\s*none\s*!important/);
  assert.match(mobile, /\.reel-ambient,\s*\.reel-ambient-video\s*\{\s*display:\s*none;/);
  assert.match(mobile, /\.reel-dialog:not\(\.reel-landscape\)\s+\.reel-ambient,\s*\.reel-dialog:not\(\.reel-landscape\)\s+\.reel-ambient-video\s*\{[\s\S]*?filter:\s*blur\(/);
  assert.match(mobile, /\.reel-dialog:not\(\.reel-landscape\)\s+\.reel-ambient-video\.is-ready\s*\{/);
  assert.match(mobile, /\.reel-dialog:not\(\.reel-landscape\)\s+\.reel-video\s*\{[\s\S]*?--reel-ratio[\s\S]*?object-fit:\s*contain[\s\S]*?background:\s*transparent[\s\S]*?mask-image:\s*linear-gradient\(180deg/);
  assert.match(mobile, /\.reel-dialog\.reel-landscape\s+\.reel-video\s*\{\s*object-fit:\s*contain/);
  assert.match(mobile, /\.reel-dialog\s+\.reel-close,\s*\.reel-dialog\s+\.reel-fullscreen\s*\{/);
  assert.doesNotMatch(mobile, /\.reel-dialog\s+\.reel-fullscreen,[\s\S]*?display:\s*none\s*!important/);
  assert.ok(reel.includes('class="reel-ambient-video"') && reel.includes('drawImage(') && reel.includes('requestVideoFrameCallback') && reel.includes("'--reel-ratio'"));
  assert.ok(reel.includes("aria-label=\"关闭\">'+icon('close')"));
});

test('reel.js 手机端竖屏将唯一解码中的视频按铺满裁切绘制到羽化背景画布且不重复创建 video', async () => {
  const drawCalls = [];
  const docEvents = new FakeEl('document');
  class FakeCanvas extends FakeEl {
    constructor() { super('canvas'); this.width = 0; this.height = 0; }
    getContext() {
      return {
        drawImage(video, sx, sy, sw, sh, dx, dy, dw, dh) {
          drawCalls.push({ video, sx, sy, sw, sh, dx, dy, dw, dh });
        }
      };
    }
  }
  const document = {
    body: new FakeEl('body'), documentElement: new FakeEl('html'), fullscreenElement: null, activeElement: null,
    createElement(tag) {
      const lower = String(tag).toLowerCase();
      const n = lower === 'video' ? new FakeVideo() : lower === 'canvas' ? new FakeCanvas() : new FakeEl(tag);
      n.ownerDocument = document;
      return n;
    },
    querySelector: sel => document.body.querySelector(sel),
    querySelectorAll: sel => document.body.querySelectorAll(sel),
    addEventListener: (...args) => docEvents.addEventListener(...args)
  };
  document.body.ownerDocument = document;
  // 让 innerHTML 解析出来的 <canvas> 也是 FakeCanvas
  const origInnerHTML = Object.getOwnPropertyDescriptor(FakeEl.prototype, 'innerHTML');
  Object.defineProperty(FakeEl.prototype, 'innerHTML', {
    set(markup) {
      origInnerHTML.set.call(this, markup);
      this.children = this.children.map(ch => {
        if (ch.tagName !== 'CANVAS') return ch;
        const c = new FakeCanvas();
        c.ownerDocument = ch.ownerDocument;
        c.parent = this;
        c.attributes = ch.attributes;
        c.className = ch.className;
        return c;
      });
    },
    get() { return origInnerHTML.get.call(this); },
    configurable: true
  });
  try {
    const source = readFileSync(new URL('../public/reel.js', import.meta.url), 'utf8')
      .replace(/^import .*;\s*$/gm, '')
      .replace(/^export function /m, 'function ');
    const sandbox = {
      document, queueMicrotask, URLSearchParams,
      window: {
        innerWidth: 390, innerHeight: 844,
        matchMedia: q => ({ matches: !String(q).includes('reduced-motion') }),
        addEventListener() {}, removeEventListener() {}
      },
      localStorage: { getItem: () => null, setItem() {} },
      Image: class { set src(_) {} }, IntersectionObserver: class { observe() {} unobserve() {} }, ResizeObserver: class { observe() {} },
      setTimeout, clearTimeout, setInterval: (...a) => { const t = setInterval(...a); t.unref(); return t; }, clearInterval,
      api: async () => ({ items: [{ id: 'p1', title: '竖屏测试', state: 'ready', width: 1080, height: 1920, coverType: 'jpg' }], pages: 1 }),
      icon: () => '<svg></svg>', escapeHtml: String
    };
    runInNewContext(source, sandbox);
    const reel = sandbox.setupReel({ refresh() {}, orientation: 'portrait' });
    await reel.open();
    try {
      const slide = reel._test.active;
      slide.clientWidth = 390;
      slide.clientHeight = 844;
      assert.equal(slide.querySelectorAll('video').length, 1, '绝不能多创建一个 <video> 解码器');
      const canvas = slide.querySelector('.reel-ambient-video');
      assert.ok(canvas, '竖屏滑块应包含实时羽化视频背景画布');
      const video = slide.querySelector('video');
      video.videoWidth = 1080;
      video.videoHeight = 1920;
      video.readyState = 2;
      await video.fire('loadeddata');
      assert.equal(drawCalls.length >= 1, true, '视频帧就绪后应绘制放大铺满背景');
      const last = drawCalls.at(-1);
      assert.ok(last.sw < 1080 && last.sh === 1920, `9:16 映射到 390×844 应水平居中裁切铺满，实际 sw=${last.sw}, sh=${last.sh}`);
      assert.equal(canvas.classList.contains('is-ready'), true);
    } finally {
      reel.close();
    }
  } finally {
    Object.defineProperty(FakeEl.prototype, 'innerHTML', origInnerHTML);
  }
});

test('桌面端全屏隐藏外围元素与移除模糊层，并在打开播放器时触发 onOpen 停止背景预览', async () => {
  const styles = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
  assert.match(styles, /\.player-dialog::backdrop\{[\s\S]*?backdrop-filter:none/);
  assert.match(styles, /@media \(min-width:801px\)\{[\s\S]*?\.player-dialog:fullscreen \.player-details/);
  assert.match(styles, /\.player-osd:not\(\.show\)\{visibility:hidden\}/);

  let openedCount = 0;
  const elements = new Map();
  const el = id => {
    if (!elements.has(id)) {
      const listeners = new Map();
      elements.set(id, {
        id, textContent: '', innerHTML: '', value: '', hidden: false, open: false, disabled: false,
        classList: {
          set: new Set(),
          add(...cls) { cls.forEach(c => this.set.add(c)); },
          remove(...cls) { cls.forEach(c => this.set.delete(c)); },
          toggle(c, f) { if (f === undefined) { if (this.set.has(c)) this.set.delete(c); else this.set.add(c); } else if (f) this.set.add(c); else this.set.delete(c); },
          contains(c) { return this.set.has(c); }
        },
        setAttribute() {},
        addEventListener(n, fn) { if (!listeners.has(n)) listeners.set(n, []); listeners.get(n).push(fn); },
        querySelector() { return null; },
        showModal() { this.open = true; },
        pause() {}, load() {}, removeAttribute() {}, play: async () => {}
      });
    }
    return elements.get(id);
  };
  const source = readFileSync(new URL('../public/player.js', import.meta.url), 'utf8')
    .replace(/^import .*;\s*$/gm, '')
    .replace(/export function /g, 'function ');
  const sandbox = {
    document: { getElementById: el, querySelector: () => null, addEventListener() {}, fullscreenElement: null, webkitFullscreenElement: null },
    window: { addEventListener() {} },
    localStorage: { getItem: () => null, setItem() {} },
    setTimeout, clearTimeout,
    api: async path => path === '/api/videos/v1' ? { id: 'v1', title: '测试', state: 'ready', tags: [], duration: 10, size: 100 } : { items: [] },
    icon: () => '', escapeHtml: String, duration: () => '0:10', bytes: () => '100 B', toast() {}
  };
  runInNewContext(`${source}\nthis.setupPlayer = setupPlayer;`, sandbox);
  const player = sandbox.setupPlayer({ refresh: async () => {}, edit: async () => {}, onOpen: () => { openedCount++; } });
  await player.open('v1');
  assert.equal(openedCount, 1);
});

test('player.js 支持宽幕片单折叠记忆、片单当前高亮、倍速激活态、快捷键浮层与背景点击关闭', async () => {
  const f = playerFixture({ savedRate: '1' });
  const dialog = f.el('player-dialog');
  const shortcutsPop = f.el('player-shortcuts-pop');
  shortcutsPop.hidden = true;
  const sidebarBtn = f.el('player-sidebar-toggle');
  const shortcutsBtn = f.el('player-shortcuts-btn');
  const rateSelect = f.el('playback-rate');
  const relatedList = f.el('related-list');

  await f.player.open('v1');
  assert.equal(dialog.classList.contains('is-sidebar-collapsed'), false);
  assert.equal(sidebarBtn.getAttribute('aria-pressed'), 'true');
  assert.match(relatedList.innerHTML, /data-play="v1"[^>]*is-current|class="related-item is-current" data-play="v1"/);
  assert.match(relatedList.innerHTML, /data-play="v2"/);
  assert.equal(f.el('related-count').textContent, '1 / 2');

  // 点击正在播放的条目不会重复重新打开
  let playTriggered = false;
  relatedList.onclick({ target: { closest: () => ({ dataset: { play: 'v1' } }) } });
  assert.equal(f.player.current.id, 'v1');
  assert.equal(playTriggered, false);

  // 点击侧栏按钮与 T 快捷键折叠/展开并持久化
  sidebarBtn.onclick();
  assert.equal(dialog.classList.contains('is-sidebar-collapsed'), true);
  assert.equal(f.storage.get('yingku.player.sidebarCollapsed'), '1');
  assert.equal(sidebarBtn.getAttribute('aria-pressed'), 'false');

  const key = (k, extra = {}) => {
    for (const fn of dialog.listeners.keydown ?? []) fn({ key: k, target: { closest: () => null }, preventDefault() {}, ...extra });
  };
  key('t');
  assert.equal(dialog.classList.contains('is-sidebar-collapsed'), false);
  assert.equal(f.storage.get('yingku.player.sidebarCollapsed'), '0');

  // 倍速切换高亮 is-fast
  assert.equal(rateSelect.classList.contains('is-fast'), false);
  rateSelect.onchange({ target: { value: '1.5' } });
  assert.equal(rateSelect.classList.contains('is-fast'), true);
  key('1');
  assert.equal(rateSelect.classList.contains('is-fast'), false);

  // 快捷键浮层按钮与 ? 快捷键切换，关闭播放器时隐藏
  shortcutsBtn.onclick();
  assert.equal(shortcutsPop.hidden, false);
  assert.equal(shortcutsBtn.getAttribute('aria-expanded'), 'true');
  key('?');
  assert.equal(shortcutsPop.hidden, true);
  assert.equal(shortcutsBtn.getAttribute('aria-expanded'), 'false');
  shortcutsBtn.onclick();
  assert.equal(shortcutsPop.hidden, false);

  // 点击非沉浸模式遮罩关闭播放器并重置快捷键浮层
  const backdropTap = () => {
    for (const fn of dialog.listeners.pointerdown ?? []) fn({ target: dialog });
    for (const fn of dialog.listeners.pointerup ?? []) fn({ target: dialog });
  };
  backdropTap();
  assert.equal(dialog.open, false);
  assert.equal(shortcutsPop.hidden, true);

  // 沉浸模式下点击遮罩不关闭
  await f.player.open('v1', { immersive: true, queue: ['v1', 'v2'] });
  backdropTap();
  assert.equal(dialog.open, true);
});

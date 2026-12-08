import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { aspectOf, applyJustifiedLayout } from '../public/image-layout.js';
import { loginPage } from '../src/login-page.mjs';

test('images.html 与 image-styles.css 包含 Batch 4 搜索清空、回顶按钮且不引入分页', () => {
  const html = readFileSync(new URL('../public/images.html', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../public/image-styles.css', import.meta.url), 'utf8');
  assert.ok(html.includes('id="search-clear"'));
  assert.ok(html.includes('id="back-to-top"'));
  assert.ok(html.includes('class="search-wrap"'));
  assert.match(html, /R 旋转.*T 缩略图.*V 模式/);
  assert.equal(/id="pagination"/.test(html), false);
  assert.equal(/#pagination/.test(css), false);
  assert.match(css, /\.gallery-header\{[^}]*position:sticky/);
  assert.match(css, /\.back-to-top\{/);
});

test('image-gallery.js 支持 Ctrl+K / / 聚焦搜索、一键清空以及滚动显示回顶按钮', async () => {
  const elements = new Map(), docListeners = {}, winListeners = {}, scrolls = [];
  const doc = {
    activeElement: null,
    getElementById(id) {
      if (!elements.has(id)) {
        elements.set(id, {
          id, value: id === 'sort' ? 'newest' : '', textContent: '', innerHTML: '',
          hidden: false, disabled: false, style: {}, dataset: {},
          classList: { toggle() {}, add() {}, remove() {} },
          querySelectorAll: () => [], querySelector: () => null,
          insertAdjacentHTML() {}, replaceChildren() {}, append() {},
          showModal() {}, close() {},
          focus() { doc.activeElement = this; this.focused = true; },
          select() { this.selected = true; },
          getBoundingClientRect: () => ({ top: 0, left: 0, right: 0, bottom: 0 })
        });
      }
      return elements.get(id);
    },
    addEventListener(name, fn) { (docListeners[name] ??= []).push(fn); },
    querySelector: () => null
  };
  const win = {
    innerWidth: 1440, scrollY: 0,
    addEventListener(name, fn) { (winListeners[name] ??= []).push(fn); },
    scrollTo(opts) { scrolls.push(opts); },
    matchMedia: () => ({ matches: false })
  };
  const calls = [];
  const source = readFileSync(new URL('../public/image-gallery.js', import.meta.url), 'utf8')
    .replace(/^import .*;\s*$/gm, '')
    .replace(/export function /g, 'function ')
    .split('\ninitSession().then')[0];
  const sandbox = {
    document: doc, window: win, URLSearchParams, escapeHtml: String, bytes: String, toast() {},
    clearTimeout, setTimeout, cancelAnimationFrame() {}, requestAnimationFrame: f => f(),
    ResizeObserver: undefined, IntersectionObserver: undefined,
    createImageViewer: () => ({ current: null, loading: false, isOpen: false, open() {}, show() {}, setNeighbors() {}, close() {}, dismissFailure() {}, clear() {} }),
    api: async path => { calls.push(path); return path === '/api/image-library' ? { stats: { total: 0, bytes: 0 }, warnings: [] } : { items: [], total: 0, page: 1, pages: 1 }; },
    aspectOf, applyJustifiedLayout
  };
  runInNewContext(source + '\nthis.factory=setupImageGallery;', sandbox);
  const densityButtons = ['compact', 'comfortable', 'large'].map(d => {
    const b = doc.getElementById('density-' + d); b.dataset.density = d; b.setAttribute = () => {}; return b;
  });
  doc.getElementById('density-controls').querySelectorAll = () => densityButtons;
  sandbox.factory();

  // 回顶按钮随滚动显隐
  assert.equal(doc.getElementById('back-to-top').hidden, true);
  win.scrollY = 600;
  for (const fn of winListeners.scroll ?? []) fn();
  assert.equal(doc.getElementById('back-to-top').hidden, false);
  doc.getElementById('back-to-top').onclick();
  assert.equal(scrolls.at(-1)?.top, 0);

  // / 快捷键聚焦搜索
  for (const fn of docListeners.keydown ?? []) fn({ key: '/', defaultPrevented: false, target: { closest: () => null }, preventDefault() {} });
  assert.equal(doc.getElementById('search').focused, true);

  // 输入与清空按钮
  doc.getElementById('search').value = '海景';
  doc.getElementById('search').oninput();
  assert.equal(doc.getElementById('search-clear').hidden, false);
  doc.getElementById('search-clear').onclick();
  assert.equal(doc.getElementById('search').value, '');
  assert.equal(doc.getElementById('search-clear').hidden, true);
  assert.ok(calls.some(p => p.startsWith('/api/images?')));
});

test('image-viewer.js 支持 + / - / 0 / 1 / R / Shift+R / T / V 快捷键', async () => {
  const elements = new Map(), docListeners = {}, images = [];
  class Image {
    style = { values: {}, setProperty(k, v) { this.values[k] = v; }, removeProperty(k) { delete this.values[k]; } };
    classList = { add() {}, remove() {}, toggle() {} };
    naturalWidth = 2000; naturalHeight = 1000;
    constructor() { images.push(this); }
    removeAttribute() { this.src = ''; }
    getBoundingClientRect() { return { left: 0, top: 0, width: parseFloat(this.style.width) || 1000, height: parseFloat(this.style.height) || 500 }; }
  }
  const el = id => {
    if (!elements.has(id)) {
      const classes = new Set(), attrs = {};
      elements.set(id, {
        id, textContent: '', innerHTML: '', hidden: id === 'lb-rotation-panel', disabled: false, open: false,
        style: { values: {}, setProperty(k, v) { this.values[k] = v; }, removeProperty(k) { delete this.values[k]; } },
        dataset: {}, attributes: attrs,
        classList: { add(x) { classes.add(x); }, remove(x) { classes.delete(x); }, contains(x) { return classes.has(x); }, toggle(x, on) { on ? classes.add(x) : classes.delete(x); } },
        setAttribute(k, v) { attrs[k] = String(v); }, removeAttribute(k) { delete attrs[k]; },
        replaceChildren(...c) { this.children = c; }, append(...c) { this.children = c; },
        querySelector() { return null; }, querySelectorAll() { return []; },
        addEventListener() {}, focus() {}, contains: () => true,
        scrollLeft: 0, scrollTop: 0, clientWidth: 1000, clientHeight: 800,
        getBoundingClientRect: () => ({ top: 0, left: 0, width: 1000, height: 800 })
      });
    }
    return elements.get(id);
  };
  const body = { style: {} };
  const doc = { activeElement: body, body, getElementById: el, createElement: tag => ({ tag }), querySelector: () => null, addEventListener(n, fn) { (docListeners[n] ??= []).push(fn); } };
  const source = readFileSync(new URL('../public/image-viewer.js', import.meta.url), 'utf8').replace(/^import .*;\s*$/gm, '').replace(/export function /g, 'function ');
  const sandbox = {
    document: doc, Image, requestAnimationFrame: fn => fn(), setTimeout: () => 1, clearTimeout() {},
    window: { addEventListener() {} }, globalThis: {},
    stackGeometry: () => ({ main: { width: 500, height: 250 } })
  };
  sandbox.globalThis = sandbox;
  runInNewContext(source + '\nthis.factory=createImageViewer;', sandbox);
  const viewer = sandbox.factory({});

  const fireKey = (key, extra = {}) => {
    for (const fn of docListeners.keydown ?? []) {
      fn({ key, defaultPrevented: false, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, target: { closest: () => null }, preventDefault() {}, ...extra });
    }
  };

  // 未打开时忽略快捷键
  fireKey('t');
  assert.equal(el('lb-filmstrip').hidden, true);

  const opening = viewer.open({ id: 'img1', title: '图一' });
  images[0].onload();
  await opening;

  // + 放大, 1 原尺寸, 0 适应
  fireKey('+');
  assert.notEqual(el('lb-zoom-label').textContent, '适应');
  fireKey('1');
  assert.equal(el('lb-zoom-label').textContent, '100%');
  fireKey('0');
  assert.equal(el('lb-zoom-label').textContent, '适应');

  // R 右转 90°, Shift+R 左转 90°
  fireKey('r');
  assert.equal(el('lb-rotation-label').textContent, '90°');
  fireKey('R', { shiftKey: true });
  assert.equal(el('lb-rotation-label').textContent, '0°');

  // T 切换缩略图条, V 切换专注/叠放模式（默认专注，按 V 切到叠放，再按 V 切回专注）
  fireKey('t');
  assert.equal(el('lb-filmstrip').hidden, false);
  fireKey('v');
  assert.equal(el('lb-mode-stack').attributes['aria-pressed'], 'true');
  assert.equal(el('lb-stack').hidden, false);
  fireKey('v');
  assert.equal(el('lb-mode-focus').attributes['aria-pressed'], 'true');
  assert.equal(el('lb-stack').hidden, true);
});

test('images.html、image-styles.css 与 login-page.mjs 对齐 Obsidian Cinema 主题且保留关键行为', () => {
  const html = readFileSync(new URL('../public/images.html', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../public/image-styles.css', import.meta.url), 'utf8');
  assert.ok(html.includes('class="brand-mark"'));
  const moreMenu = html.split('class="lb-more-menu"')[1] || '';
  assert.ok(moreMenu.includes('id="lb-fit"') && moreMenu.includes('id="lb-rotate-left"'), '缩放与旋转次级按钮应收进更多菜单');
  assert.match(css, /--bg:#08080a;/);
  assert.match(css, /--accent:#e5c185;/);
  assert.match(css, /\.lb-toolbar\{[^}]*linear-gradient\(180deg,rgba\(5,5,7/);
  assert.match(css, /\.lb-shortcuts\{display:none!important\}/);
  assert.match(css, /\.lb-stack-card:hover,\.lb-stack-card:focus-visible\{[^}]*z-index:0/);
  assert.match(css, /\.lb-stack-hint\{/);
  assert.match(css, /object-fit:contain/);
  assert.equal(/#pagination/.test(css), false);

  const page = loginPage({ error: '密码<错误>', notice: '已退出', next: '/images' });
  assert.match(page, /#08080a/);
  assert.match(page, /#e5c185/);
  assert.match(page, /#f5f3ef/);
  assert.equal(page.includes('#ff7959'), false);
  assert.match(page, /访问密码/);
  assert.match(page, /action="\/login"/);
  assert.match(page, /密码&lt;错误&gt;/);
  assert.match(page, /value="\/images"/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { icon } from '../public/ui.js';
import { parseTagInput, mergeTags, suggestedTags, tagLabel, fillTagSuggestions, MAX_TAG_LENGTH } from '../public/tags.js';
import { createPaginationRenderer } from '../public/pagination.js';

function fakeElement(ownerDocument) {
  const children = [], queries = new Map(), classes = new Set(), attrs = new Map(), listeners = {};
  return {
    children, ownerDocument, value: '', textContent: '', innerHTML: '', className: '',
    hidden: false, disabled: false, checked: false, currentTime: 0, style: { setProperty(k, v) { this[k] = v; }, removeProperty(k) { delete this[k]; } }, dataset: {}, files: [], open: false,
    listeners,
    classList: {
      toggle(c, force) { const next = force === undefined ? !classes.has(c) : Boolean(force); if (next) classes.add(c); else classes.delete(c); return next; },
      add(c) { classes.add(c); },
      remove(c) { classes.delete(c); },
      contains(c) { return classes.has(c); }
    },
    append(...nodes) { children.push(...nodes); },
    replaceChildren(...nodes) { children.length = 0; children.push(...nodes); },
    remove() {},
    removeAttribute(k) { delete this[k]; attrs.delete(k); },
    pause() { this.paused = true; },
    play() { this.paused = false; return Promise.resolve(); },
    load() {},
    focus() { ownerDocument.activeElement = this; },
    select() {},
    click() {},
    showModal() { this.open = true; },
    close() { this.open = false; },
    querySelector(selector) { if (!queries.has(selector)) queries.set(selector, fakeElement(ownerDocument)); return queries.get(selector); },
    querySelectorAll() { return []; },
    addEventListener(name, fn) { (listeners[name] ??= []).push(fn); },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 100, height: 40 }; }
  };
}

function runBatch1App({ apiImpl, savedHeroCollapsed = '0', savedFavoritesHeroCollapsed = '0', savedRecentHeroCollapsed = '0', animateHero = false, innerWidth = 1440, coarsePointer = false, storage = new Map() } = {}) {
  const elements = new Map(), writes = [], docListeners = {}, winListeners = {}, playerOpens = [], reelOpens = [];
  if (!storage.has('yingku.heroCollapsed')) storage.set('yingku.heroCollapsed', savedHeroCollapsed);
  if (!storage.has('yingku.favoritesHeroCollapsed')) storage.set('yingku.favoritesHeroCollapsed', savedFavoritesHeroCollapsed);
  if (!storage.has('yingku.recentHeroCollapsed')) storage.set('yingku.recentHeroCollapsed', savedRecentHeroCollapsed);
  const body = fakeElement(null);
  const allNavBtn = fakeElement(null);
  allNavBtn.dataset.view = 'all';
  const favNavBtn = fakeElement(null);
  favNavBtn.dataset.view = 'favorites';
  const recentNavBtn = fakeElement(null);
  recentNavBtn.dataset.view = 'recent';
  const dockBtns = ['all', 'favorites', 'recent'].map(v => {
    const b = fakeElement(null);
    b.dataset.mobileView = v;
    return b;
  });
  const orientBtns = ['', 'portrait', 'landscape'].map(o => {
    const b = fakeElement(null);
    b.dataset.mobileOrientation = o;
    return b;
  });
  const document = {
    body,
    activeElement: null,
    getElementById(id) {
      if (!elements.has(id)) {
        const el = fakeElement(document);
        if (id === 'mobile-dock') el.querySelectorAll = sel => sel === '[data-mobile-view]' ? dockBtns : [];
        if (id === 'mobile-more-sheet') { el.hidden = true; el.querySelectorAll = sel => sel === '[data-mobile-orientation]' ? orientBtns : []; }
        elements.set(id, el);
      }
      return elements.get(id);
    },
    createElement() { return fakeElement(document); },
    querySelector() { return null; },
    querySelectorAll(selector) {
      if (selector === '[data-view="all"]') return [allNavBtn];
      if (selector === '[data-view="favorites"]') return [favNavBtn];
      if (selector === '[data-view="recent"]') return [recentNavBtn];
      if (selector === '[data-view]') return [allNavBtn, favNavBtn, recentNavBtn];
      return [];
    },
    addEventListener(name, fn) { (docListeners[name] ??= []).push(fn); }
  };
  body.ownerDocument = document;
  allNavBtn.ownerDocument = document;
  favNavBtn.ownerDocument = document;
  recentNavBtn.ownerDocument = document;
  for (const b of [...dockBtns, ...orientBtns]) b.ownerDocument = document;
  const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8')
    .replace(/^import .*;\s*$/gm, '')
    .replace(/^start\(\)\.catch\(report\);\s*$/m, '');
  const sandbox = {
    document,
    window: {
      scrollY: 0,
      innerWidth,
      innerHeight: 900,
      matchMedia: q => ({ matches: coarsePointer && String(q).includes('pointer: coarse') }),
      addEventListener(name, fn) { (winListeners[name] ??= []).push(fn); },
      scrollTo() {},
      ...(animateHero ? { getComputedStyle: () => ({}) } : {})
    },
    localStorage: {
      getItem: key => storage.has(key) ? storage.get(key) : null,
      setItem: (key, val) => { storage.set(key, String(val)); writes.push([key, String(val)]); }
    },
    URLSearchParams, AbortController, setTimeout, clearTimeout,
    api: apiImpl || (async path => path === '/api/library'
      ? { stats: { total: 0, favorites: 0, ungrouped: 0, bytes: 0 }, groups: [], tags: [], warnings: [] }
      : { items: [], total: 0, page: 1, pages: 1 }),
    initSession: async () => {},
    fillIcons() {}, icon: () => '', escapeHtml: String, bytes: n => `${n} B`, duration: () => '0:10', toast() {},
    setupUploads() {}, extractPreview: async () => ({}), setupPlayer: () => ({ open(id, opts) { playerOpens.push([id, opts]); } }), attachPreviews() {}, stopPreview() {},
    setupCoverPicker: () => ({ reset() {}, get cover() { return null; }, get busy() { return false; } }),
    setupReel: opts => ({ open() { reelOpens.push(opts?.orientation); }, close() {} }),
    isLanSession: () => false,
    createPaginationRenderer, parseTagInput, mergeTags, suggestedTags, tagLabel, fillTagSuggestions, MAX_TAG_LENGTH
  };
  runInNewContext(source + '\nglobalThis.__probe=()=>({state,refresh,openCardMenu,buildHeroHighlightClips});', sandbox);
  return { probe: sandbox.__probe(), document, body, window: sandbox.window, winListeners, allNavBtn, favNavBtn, recentNavBtn, dockBtns, orientBtns, element: id => elements.get(id), writes, docListeners, playerOpens, reelOpens };
}

test('ui.js 提供 sidebar 与 arrowUp 图标路径（不回退到默认胶片图标）', () => {
  const film = icon('film');
  const sidebar = icon('sidebar');
  const arrowUp = icon('arrowUp');
  assert.notEqual(sidebar, film);
  assert.notEqual(arrowUp, film);
  assert.match(sidebar, /M9 3v18/);
  assert.match(arrowUp, /M12 19V5/);
});

test('index.html 包含 1B 影院顶栏浮层与首屏巨幕舞台结构且保留关键功能 ID', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  for (const id of ['continue-hero', 'continue-hero-collapsed', 'hero-ambient-img', 'hero-media-frame', 'hero-preview-video', 'hero-preview-quad', 'hero-wing-prev', 'hero-wing-next', 'hero-recent-strip', 'hero-play', 'hero-favorite', 'hero-collapse', 'hero-collapse-label', 'hero-expand', 'player-immersive-bar', 'groups-trigger', 'groups-popover', 'groups-all-reset', 'reel-menu-trigger', 'reel-popover', 'filter-trigger', 'filter-popover', 'search-clear', 'back-to-top', 'search', 'reel-scope', 'reel-landscape-button', 'reel-button', 'upload-button', 'logout-button', 'mobile-search-toggle', 'mobile-more-trigger', 'mobile-search-cancel', 'mobile-active-strip', 'mobile-active-clear', 'mobile-dock', 'mobile-more-sheet', 'mobile-sort', 'mobile-sheet-groups', 'mobile-sheet-tags', 'mobile-sheet-upload']) {
    assert.ok(html.includes(`id="${id}"`), `index.html 缺少 id="${id}"`);
  }
  assert.equal(html.includes('id="nav-stage"'), false);
  assert.equal(html.includes('data-stage-nav'), false);
  assert.equal(html.includes('<aside class="sidebar"'), false);
  assert.ok(html.includes('class="reel-controls"'));
});

test('styles.css 与 mobile.css 包含 1B 独占巨幕舞台、Ambilight 竖屏流光羽化、悬停预览与 44px 触控规则', () => {
  const styles = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
  const mobile = readFileSync(new URL('../public/mobile.css', import.meta.url), 'utf8');
  assert.match(styles, /\.topbar\.cinema-nav\{[^}]*position:sticky/);
  assert.match(styles, /body\.is-stage-mode #video-grid/);
  assert.match(styles, /\.continue-hero\{/);
  assert.match(styles, /\.continue-hero\.is-portrait \.hero-ambient\{/);
  assert.match(styles, /\.continue-hero\.is-portrait \.hero-media-frame\{[^}]*mask-image:linear-gradient\(90deg/);
  assert.match(styles, /\.hero-wing\{/);
  assert.match(styles, /\.player-dialog\.is-immersive\{/);
  assert.match(styles, /\.hero-preview-video\{/);
  assert.match(styles, /\.hero-preview-quad\{/);
  assert.match(styles, /\.continue-hero\.is-portrait\.is-quad-preview \.hero-media-frame\{/);
  assert.match(styles, /\.continue-hero\.is-collapsing\{/);
  assert.match(styles, /\.continue-hero\.is-entering\{/);
  assert.match(styles, /\.continue-hero\.is-switching-next \.hero-content\{/);
  assert.match(styles, /@keyframes heroStageEnter\{/);
  assert.match(styles, /@keyframes heroMediaFade\{/);
  assert.match(styles, /@keyframes heroSwitchNext\{/);
  assert.match(styles, /@keyframes heroSwitchPrev\{/);
  assert.match(styles, /@keyframes libraryReveal\{/);
  assert.match(styles, /\.continue-hero\.is-previewing \.hero-stage-footer\{opacity:\.56\}/);
  assert.match(styles, /\.continue-hero\.is-portrait \.hero-media-frame\{/);
  assert.match(styles, /\.glass-popover\{/);
  assert.match(styles, /\.card-menu\.open-up\{/);
  assert.match(styles, /\.back-to-top\{/);
  assert.match(mobile, /#search-clear\s*\{[^}]*min-height:\s*44px/);
  assert.match(mobile, /\.video-grid \.card-tag\s*\{[^}]*min-height:\s*44px/);
  assert.match(mobile, /\.topbar\.cinema-nav\s*\{/);
  assert.match(mobile, /\.glass-popover\s*\{/);
  assert.match(mobile, /\.continue-hero\.is-previewing \.hero-stage-footer,/);
  assert.match(mobile, /\.hero-pick-btn,/);
  assert.match(mobile, /\.mobile-dock\s*\{/);
  assert.match(mobile, /\.mobile-more-sheet:not\(\[hidden\]\)\s*\{/);
  assert.match(mobile, /\.hero-preview-badge,\s*\.hero-eyebrow-row/);
  assert.match(mobile, /\.video-grid \.card-preview,\s*\.video-grid \.card-meta/);
});

test('app.js 支持 1B 顶栏浮层互斥开关、Esc 关闭、搜索清空、标签筛选及精简卡片菜单', async () => {
  const f = runBatch1App({
    apiImpl: async path => {
      if (path === '/api/library') return { stats: { total: 1, favorites: 0, ungrouped: 0, bytes: 1024 }, groups: [{ id: 'g1', name: '风景片', count: 1 }], tags: [{ tag: '风景', count: 1 }], warnings: [] };
      if (path.startsWith('/api/videos?')) return { items: [{ id: 'v1', title: '山海记录', groupId: 'g1', size: 1024, duration: 15, progress: 0, favorite: false, state: 'ready', missing: false, coverType: null, coverVersion: 0, tags: ['风景', '旅拍'] }], total: 1, page: 1, pages: 1 };
      return { ok: true };
    }
  });

  // 初始浮层关闭；点击分组打开，点击筛选浮层会互斥关闭分组浮层，按 Esc 关闭当前浮层
  for (const id of ['groups-popover', 'reel-popover', 'filter-popover']) f.document.getElementById(id).hidden = true;
  f.element('groups-trigger').onclick({});
  assert.equal(f.element('groups-popover').hidden, false);
  assert.equal(f.element('groups-trigger').getAttribute('aria-expanded'), 'true');
  f.element('filter-trigger').onclick({});
  assert.equal(f.element('groups-popover').hidden, true);
  assert.equal(f.element('filter-popover').hidden, false);
  for (const fn of f.docListeners.keydown) fn({ key: 'Escape', target: { closest: () => null } });
  assert.equal(f.element('filter-popover').hidden, true);
  assert.equal(f.element('filter-trigger').getAttribute('aria-expanded'), 'false');

  // 搜索输入与一键清空
  f.element('search').value = '旅拍';
  f.element('search').oninput();
  assert.equal(f.element('search-clear').hidden, false);
  await f.element('search-clear').onclick();
  assert.equal(f.element('search').value, '');
  assert.equal(f.probe.state.q, '');
  assert.equal(f.element('search-clear').hidden, true);

  // 点击卡片上的标签胶囊可直接筛选（使用独立的 tag 精确筛选，不覆盖搜索框）
  await f.probe.refresh();
  assert.match(f.element('video-grid').innerHTML, /data-tag="风景"/);
  await f.element('video-grid').onclick({
    target: { closest: sel => sel === '[data-tag]' ? { dataset: { tag: '风景' } } : null }
  });
  assert.equal(f.probe.state.tag, '风景');
  assert.equal(f.probe.state.q, '');

  // 卡片菜单不包含多余的收藏项，仅保留编辑、重生成预览和删除
  const card = fakeElement(f.document);
  card.dataset.id = 'v1';
  const menu = f.probe.openCardMenu(card);
  assert.ok(menu);
  assert.doesNotMatch(menu.innerHTML, /data-command="favorite"|加入收藏|取消收藏/);
  assert.match(menu.innerHTML, /data-command="edit"/);
  assert.match(menu.innerHTML, /data-command="preview"/);
  assert.match(menu.innerHTML, /data-command="delete"/);
});

test('app.js 支持竖屏 Ambilight 流光羽化 + 横屏全幅宽银幕混排切换、自动静音预览与收起切全部影片', async () => {
  const heroItem = { id: 'h1', title: '夜雨霓虹竖屏测试', groupId: 'g1', size: 2048, duration: 100, progress: 40, width: 720, height: 1280, favorite: true, state: 'ready', missing: false, coverType: 'image/jpeg', coverVersion: 3, tags: ['夜景', '竖屏'] };
  const heroItem2 = { id: 'h2', title: '冰湖暮色横屏测试', groupId: 'g1', size: 4096, duration: 200, progress: 0, width: 1920, height: 1080, favorite: false, state: 'ready', missing: false, coverType: 'image/jpeg', coverVersion: 1, tags: ['风景'] };
  const f = runBatch1App({
    apiImpl: async path => {
      if (path === '/api/library') return { stats: { total: 2, favorites: 1, ungrouped: 0, bytes: 6144 }, groups: [{ id: 'g1', name: '城市夜色', count: 2 }], tags: [{ tag: '夜景', count: 1 }], warnings: [] };
      if (path.includes('view=recent&limit=5')) return { items: [heroItem, heroItem2], total: 2, page: 1, pages: 1 };
      if (path.startsWith('/api/videos?')) return { items: [heroItem, heroItem2], total: 2, page: 1, pages: 1 };
      return { ok: true };
    }
  });

  // 在「最近」混排巨幕中验证竖屏 Ambilight 侧翼与横屏全幅宽银幕切换
  await f.element('primary-nav').onclick({ target: { closest: sel => sel === '[data-view]' ? { dataset: { view: 'recent' } } : null } });
  assert.equal(f.body.classList.contains('is-stage-mode'), true);
  assert.equal(f.element('continue-hero').hidden, false);
  assert.equal(f.element('continue-hero-collapsed').hidden, true);
  assert.equal(f.element('continue-hero').classList.contains('is-portrait'), true);
  assert.equal(f.element('hero-title').textContent, '夜雨霓虹竖屏测试');
  assert.equal(f.element('hero-progress-wrap').hidden, false);
  assert.equal(f.element('hero-play-label').textContent, '继续播放');
  assert.equal(f.element('hero-collapsed-play').textContent, '继续播放');
  assert.equal(f.element('hero-favorite').classList.contains('is-favorite'), true);
  assert.equal(f.element('hero-bg-img').src, '/covers/h1?v=3');
  assert.match(f.element('hero-recent-strip').innerHTML, /data-hero-pick="h2"/);
  // 竖屏左右侧翼展示相邻视频封面与标题
  assert.equal(f.element('hero-wing-prev').hidden, false);
  assert.equal(f.element('hero-wing-next').hidden, false);
  assert.equal(f.element('hero-wing-next-title').textContent, '冰湖暮色横屏测试');
  assert.equal(f.element('hero-wing-next-img').src, '/covers/h2?v=1');

  // 无需悬停，进入巨幕后自动静音预览；「最近」使用续播进度 40s 起播
  const hero = f.element('continue-hero'), video = f.element('hero-preview-video');
  await new Promise(r => setTimeout(r, 240));
  assert.equal(video.src, '/media/h1');
  assert.equal(video.muted, true);
  assert.equal(video.autoplay, true);
  assert.equal(video.hidden, false);
  video.duration = 100;
  video.onloadedmetadata();
  assert.equal(video.currentTime, 40);
  await video.onseeked();
  assert.equal(hero.classList.contains('is-previewing'), true);

  // 点击头区播放按钮或舞台空白直接进入沉浸全屏播放并带上头区队列
  await f.element('hero-play').onclick({});
  await f.element('continue-hero').onclick({ target: { closest: () => null } });
  assert.equal(f.playerOpens.length, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(f.playerOpens.at(-1))), ['h1', { immersive: true, queue: ['h1', 'h2'] }]);

  // 点击右侧翼切换为横屏：退出 .is-portrait、隐藏侧翼并自动切换预览视频
  f.element('hero-wing-next').onclick({});
  assert.equal(f.element('hero-title').textContent, '冰湖暮色横屏测试');
  assert.equal(f.element('continue-hero').classList.contains('is-portrait'), false);
  assert.equal(f.element('hero-wing-prev').hidden, true);
  assert.equal(f.element('hero-wing-next').hidden, true);
  assert.equal(f.element('hero-bg-img').src, '/covers/h2?v=1');
  await new Promise(r => setTimeout(r, 240));
  assert.equal(video.src, '/media/h2');

  // 切回竖屏 h1 恢复 Ambilight 无边流光态
  f.element('hero-recent-strip').onclick({ target: { closest: () => ({ dataset: { heroPick: 'h1' } }) } });
  assert.equal(f.element('continue-hero').classList.contains('is-portrait'), true);

  // 切至桌面「全部」巨幕（仅展示横屏 h2，不显示进度条并从 0 起播）
  await f.element('primary-nav').onclick({ target: { closest: sel => sel === '[data-view]' ? { dataset: { view: 'all' } } : null } });
  assert.equal(f.element('hero-title').textContent, '冰湖暮色横屏测试');
  assert.equal(f.element('continue-hero').classList.contains('is-portrait'), false);
  assert.equal(f.element('hero-progress-wrap').hidden, true);
  assert.equal(f.element('hero-play-label').textContent, '立即播放');
  assert.equal(f.element('hero-collapsed-play').textContent, '立即播放');

  // 收起头区进入全部影片列表，立即停止并释放自动预览；再展开回巨幕态，或通过顶栏导航切换
  f.element('hero-collapse').onclick({});
  assert.equal(f.body.classList.contains('is-stage-mode'), false);
  assert.equal(f.element('continue-hero').hidden, true);
  assert.equal(f.element('continue-hero-collapsed').hidden, false);
  assert.equal(hero.classList.contains('is-previewing'), false);
  assert.equal(video.hidden, true);
  assert.equal(video.src, undefined);
  assert.deepEqual(f.writes.at(-1), ['yingku.heroCollapsed', '1']);
  f.element('hero-expand').onclick();
  assert.equal(f.body.classList.contains('is-stage-mode'), true);
  assert.equal(f.element('continue-hero').hidden, false);
  assert.deepEqual(f.writes.at(-1), ['yingku.heroCollapsed', '0']);

  // 「全部」合并承载巨幕与全部影片：在巨幕态点击「全部」收起进入影片墙，再点击「全部」切回巨幕舞台，且始终保持 active
  assert.equal(f.body.classList.contains('is-stage-mode'), true);
  assert.equal(f.allNavBtn.classList.contains('active'), true);
  assert.equal(f.allNavBtn.title, '再次点击收起巨幕，查看全部影片');
  await f.element('primary-nav').onclick({ target: { closest: sel => sel === '[data-view]' ? { dataset: { view: 'all' } } : null } });
  assert.equal(f.body.classList.contains('is-stage-mode'), false);
  assert.equal(f.allNavBtn.classList.contains('active'), true);
  assert.equal(f.allNavBtn.title, '再次点击展开全部巨幕');
  await f.element('primary-nav').onclick({ target: { closest: sel => sel === '[data-view]' ? { dataset: { view: 'all' } } : null } });
  assert.equal(f.body.classList.contains('is-stage-mode'), true);
  assert.equal(f.allNavBtn.classList.contains('active'), true);

  // 从非巨幕视图（分组）切回「全部」时保留当前巨幕展开/收起状态（不强行改写）
  await f.element('group-nav').onclick({ target: { closest: sel => sel === '[data-group]' ? { dataset: { group: 'g1' } } : null } });
  assert.equal(f.body.classList.contains('is-stage-mode'), false);
  await f.element('primary-nav').onclick({ target: { closest: sel => sel === '[data-view]' ? { dataset: { view: 'all' } } : null } });
  assert.equal(f.body.classList.contains('is-stage-mode'), true);
  f.element('hero-collapse').onclick({});
  await f.element('group-nav').onclick({ target: { closest: sel => sel === '[data-group]' ? { dataset: { group: 'g1' } } : null } });
  await f.element('primary-nav').onclick({ target: { closest: sel => sel === '[data-view]' ? { dataset: { view: 'all' } } : null } });
  assert.equal(f.body.classList.contains('is-stage-mode'), false);
  assert.equal(f.element('continue-hero-collapsed').hidden, false);
  f.element('hero-expand').onclick();

  // 按标签筛选时自动退出巨幕态并停止预览、隐藏收起条
  f.probe.state.tag = '夜景';
  await f.probe.refresh();
  assert.equal(f.body.classList.contains('is-stage-mode'), false);
  assert.equal(f.element('continue-hero').hidden, true);
  assert.equal(f.element('continue-hero-collapsed').hidden, true);
  assert.equal(video.hidden, true);
  assert.equal(video.src, undefined);
});

test('app.js 支持巨幕收起与展开的平滑过渡动画状态类', async () => {
  const heroItem = { id: 'h1', title: '动画测试片', groupId: 'g1', size: 1024, duration: 60, progress: 10, width: 1920, height: 1080, favorite: false, state: 'ready', missing: false, coverType: 'image/jpeg', coverVersion: 1, tags: [] };
  const f = runBatch1App({
    animateHero: true,
    apiImpl: async path => {
      if (path === '/api/library') return { stats: { total: 1, favorites: 0, ungrouped: 0, bytes: 1024 }, groups: [], tags: [], warnings: [] };
      if (path.includes('view=recent&limit=5')) return { items: [heroItem], total: 1, page: 1, pages: 1 };
      if (path.startsWith('/api/videos?')) return { items: [heroItem], total: 1, page: 1, pages: 1 };
      return { ok: true };
    }
  });

  await f.probe.refresh();
  const hero = f.element('continue-hero');
  f.element('hero-collapse').onclick({});
  assert.equal(hero.classList.contains('is-collapsing'), true);
  assert.equal(hero.hidden, false);

  await new Promise(r => setTimeout(r, 270));
  assert.equal(hero.classList.contains('is-collapsing'), false);
  assert.equal(hero.hidden, true);
  assert.equal(f.body.classList.contains('is-stage-mode'), false);
  assert.equal(f.body.classList.contains('is-library-entering'), true);

  f.element('hero-expand').onclick();
  assert.equal(hero.hidden, false);
  assert.equal(f.body.classList.contains('is-stage-mode'), true);
  assert.equal(hero.classList.contains('is-entering'), true);
  await new Promise(r => setTimeout(r, 410));
  assert.equal(hero.classList.contains('is-entering'), false);
});

test('app.js 支持头区鼠标滚轮循环切换上下条、防连跳冷却与边界拦截', async () => {
  const items = Array.from({ length: 6 }, (_, i) => ({
    id: `h${i + 1}`,
    title: `巨幕片 ${i + 1}`,
    groupId: 'g1',
    size: 1024,
    duration: 90,
    progress: i === 0 ? 15 : 0,
    width: 1920,
    height: 1080,
    favorite: false,
    state: 'ready',
    missing: false,
    coverType: 'image/jpeg',
    coverVersion: 1,
    tags: []
  }));
  const f = runBatch1App({
    animateHero: true,
    apiImpl: async path => {
      if (path === '/api/library') return { stats: { total: 6, favorites: 0, ungrouped: 0, bytes: 6144 }, groups: [], tags: [], warnings: [] };
      if (path.includes('view=recent&limit=5')) return { items: items.slice(0, 2), total: 2, page: 1, pages: 1 };
      if (path.startsWith('/api/videos?')) return { items, total: 6, page: 1, pages: 1 };
      return { ok: true };
    }
  });

  for (const id of ['groups-popover', 'reel-popover', 'filter-popover']) f.document.getElementById(id).hidden = true;
  await f.probe.refresh();
  const hero = f.element('continue-hero');
  const wheelHandlers = hero.listeners.wheel || [];
  assert.equal(wheelHandlers.length, 1);
  const picks = f.probe.state.heroCandidates;
  assert.equal(picks.length, 6);
  assert.equal(f.element('hero-title').textContent, picks[0].title);
  assert.equal(f.element('hero-recent-label').textContent, '滚轮 / 点按切换 · 1 / 6');
  assert.equal((f.element('hero-recent-strip').innerHTML.match(/data-hero-pick=/g) || []).length, 5);

  const dispatchWheel = overrides => {
    let prevented = false;
    for (const fn of wheelHandlers) fn({ deltaY: 120, deltaX: 0, ctrlKey: false, metaKey: false, preventDefault() { prevented = true; }, ...overrides });
    return prevented;
  };

  assert.equal(dispatchWheel({ deltaY: 120 }), true);
  assert.equal(f.element('hero-title').textContent, picks[1].title);
  assert.equal(f.element('hero-recent-label').textContent, '滚轮 / 点按切换 · 2 / 6');
  assert.equal(hero.classList.contains('is-switching-next'), true);

  // 冷却期内再次滚动：拦截页面滚动但不会连跳
  assert.equal(dispatchWheel({ deltaY: 120 }), true);
  assert.equal(f.element('hero-title').textContent, picks[1].title);

  // 按住 Ctrl 缩放或浮层打开时不拦截、不切换
  assert.equal(dispatchWheel({ deltaY: 120, ctrlKey: true }), false);
  f.element('groups-popover').hidden = false;
  assert.equal(dispatchWheel({ deltaY: 120 }), false);
  f.element('groups-popover').hidden = true;

  // 冷却期结束后向上滚动退回第 1 条，再向上滚动循环到最后一条第 6 条
  await new Promise(r => setTimeout(r, 360));
  assert.equal(dispatchWheel({ deltaY: -120 }), true);
  assert.equal(f.element('hero-title').textContent, picks[0].title);
  assert.equal(hero.classList.contains('is-switching-prev'), true);

  await new Promise(r => setTimeout(r, 360));
  assert.equal(dispatchWheel({ deltaY: -120 }), true);
  assert.equal(f.element('hero-title').textContent, picks[5].title);
  assert.equal(f.element('hero-recent-label').textContent, '滚轮 / 点按切换 · 6 / 6');
});

test('app.js 支持「收藏」巨幕舞台、2×2 四格分段自动预览、独立折叠记忆及取消收藏顺延', async () => {
  const db = [
    { id: 'v1', title: '普通近期视频', groupId: 'g1', size: 1024, duration: 90, progress: 20, width: 1920, height: 1080, favorite: false, state: 'ready', missing: false, coverType: 'image/jpeg', coverVersion: 1, tags: [] },
    { id: 'f1', title: '收藏竖屏片', groupId: 'g1', size: 2048, duration: 75, progress: 30, width: 720, height: 1280, favorite: true, state: 'ready', missing: false, coverType: 'image/jpeg', coverVersion: 2, tags: ['精选'] },
    { id: 'f2', title: '收藏横屏片', groupId: 'g1', size: 4096, duration: 60, progress: 0, width: 1920, height: 1080, favorite: true, state: 'ready', missing: false, coverType: 'image/jpeg', coverVersion: 1, tags: ['风景'] }
  ];
  const f = runBatch1App({
    apiImpl: async (path, method, body) => {
      if (path === '/api/library') {
        const favCount = db.filter(v => v.favorite).length;
        return { stats: { total: db.length, favorites: favCount, ungrouped: 0, bytes: 7168 }, groups: [{ id: 'g1', name: '影集', count: db.length }], tags: [], warnings: [] };
      }
      if (path.includes('view=recent')) return { items: [db[0], db[1]], total: 2, page: 1, pages: 1 };
      if (path.includes('view=favorites')) {
        const favs = db.filter(v => v.favorite);
        return { items: favs, total: favs.length, page: 1, pages: 1 };
      }
      if (path.startsWith('/api/videos?')) return { items: db, total: db.length, page: 1, pages: 1 };
      if (method === 'PATCH' && path.startsWith('/api/videos/')) {
        const id = path.split('/').pop();
        const target = db.find(v => v.id === id);
        if (target && typeof body?.favorite === 'boolean') target.favorite = body.favorite;
        return { ok: true };
      }
      return { ok: true };
    }
  });

  // 初始全部视图：选中的是横屏视频（v1 或 f2），切至收藏视图后仅展示已收藏视频且优先最近看过的收藏 f1
  await f.probe.refresh();
  assert.ok(['普通近期视频', '收藏横屏片'].includes(f.element('hero-title').textContent));

  await f.element('primary-nav').onclick({ target: { closest: sel => sel === '[data-view]' ? { dataset: { view: 'favorites' } } : null } });
  assert.equal(f.body.classList.contains('is-stage-mode'), true);
  assert.equal(f.element('continue-hero').classList.contains('is-quad-preview'), true);
  assert.equal(f.element('hero-title').textContent, '收藏竖屏片');
  assert.match(f.element('hero-eyebrow').textContent, /^继续观看 · 收藏/);
  assert.equal(f.element('hero-collapse-label').textContent, '收起头区 · 查看全部收藏');
  assert.equal(f.element('hero-total-count').textContent, '(2)');
  assert.equal(f.favNavBtn.classList.contains('active'), true);
  assert.equal(f.allNavBtn.classList.contains('active'), false);

  // 收藏巨幕自动启动 2×2 四格分段静音预览（4 路 <video>，每路 15 秒均匀分布）
  const hero = f.element('continue-hero'), quad = f.element('hero-preview-quad'), singleVideo = f.element('hero-preview-video');
  await new Promise(r => setTimeout(r, 240));
  assert.equal(quad.hidden, false);
  assert.equal(quad.children.length, 4);
  assert.equal(singleVideo.src, undefined);

  const tiles = quad.children;
  for (const tile of tiles) {
    assert.equal(tile.src, '/media/f1');
    assert.equal(tile.muted, true);
    assert.equal(tile.autoplay, true);
    tile.duration = 75; // (75 - 15) = 60 -> 0, 20, 40, 60
    tile.onloadedmetadata();
  }
  assert.equal(tiles[0].currentTime, 0);
  assert.equal(tiles[1].currentTime, 20);
  assert.equal(tiles[2].currentTime, 40);
  assert.equal(tiles[3].currentTime, 60);
  await tiles[0].onseeked();
  assert.equal(hero.classList.contains('is-previewing'), true);

  // 单格/三格失败容错：不关闭四格预览；四格全失败时才收起
  tiles[1].onerror();
  tiles[2].onerror();
  tiles[3].onerror();
  assert.equal(quad.hidden, false);
  tiles[1].currentTime = 36;
  tiles[1].ontimeupdate();
  assert.equal(tiles[1].currentTime, 20);
  tiles[0].onerror();
  assert.equal(quad.hidden, true);
  assert.equal(quad.children.length, 0);
  assert.equal(hero.classList.contains('is-previewing'), false);

  // 点击顶栏「收藏」直接收起成收藏影片墙（释放 4 个视频资源），再点击「收藏」恢复收藏巨幕
  await f.element('primary-nav').onclick({ target: { closest: sel => sel === '[data-view]' ? { dataset: { view: 'favorites' } } : null } });
  assert.equal(f.body.classList.contains('is-stage-mode'), false);
  assert.equal(f.favNavBtn.classList.contains('active'), true);
  assert.equal(f.element('continue-hero-collapsed').hidden, false);
  assert.equal(f.element('hero-expand').textContent, '展开收藏巨幕 ↓');
  assert.equal(quad.hidden, true);
  assert.equal(quad.children.length, 0);
  assert.deepEqual(f.writes.at(-1), ['yingku.favoritesHeroCollapsed', '1']);

  // 「全部」与「收藏」的折叠记忆彼此独立：此时切回「全部」，全部仍保持展开巨幕
  await f.element('primary-nav').onclick({ target: { closest: sel => sel === '[data-view]' ? { dataset: { view: 'all' } } : null } });
  assert.equal(f.body.classList.contains('is-stage-mode'), true);
  assert.equal(f.element('continue-hero').classList.contains('is-quad-preview'), false);
  assert.ok(['普通近期视频', '收藏横屏片'].includes(f.element('hero-title').textContent));

  // 切回「收藏」仍是收起状态，再点击一次「收藏」切回收藏巨幕
  await f.element('primary-nav').onclick({ target: { closest: sel => sel === '[data-view]' ? { dataset: { view: 'favorites' } } : null } });
  assert.equal(f.body.classList.contains('is-stage-mode'), false);
  await f.element('primary-nav').onclick({ target: { closest: sel => sel === '[data-view]' ? { dataset: { view: 'favorites' } } : null } });
  assert.equal(f.body.classList.contains('is-stage-mode'), true);
  assert.deepEqual(f.writes.at(-1), ['yingku.favoritesHeroCollapsed', '0']);

  // 在收藏巨幕中点击「已收藏」取消 f1 收藏：自动顺延到下一条收藏 f2；取消最后一条 f2 后自动退出巨幕进入空状态
  await f.element('hero-favorite').onclick({});
  assert.equal(f.element('hero-title').textContent, '收藏横屏片');
  assert.equal(f.element('hero-total-count').textContent, '(1)');

  await f.element('hero-favorite').onclick({});
  assert.equal(f.body.classList.contains('is-stage-mode'), false);
  assert.equal(f.element('continue-hero').hidden, true);
  assert.equal(f.element('continue-hero-collapsed').hidden, true);
  assert.equal(f.element('empty-title').textContent, '收藏想再看一次的视频');
});

test('app.js 将「全部视频巨幕」与「最近观看巨幕」分离：全部不用最近观看视频、最近观看放进「最近」视图', async () => {
  const calls = [];
  let allItems = [
    { id: 'r1', title: '最近续播片', groupId: 'g1', size: 3072, duration: 100, progress: 35, lastViewedAt: 2000, width: 1920, height: 1080, favorite: false, state: 'ready', missing: false, coverType: 'image/jpeg', coverVersion: 2, tags: ['续播'] },
    { id: 'a1', title: '全部新片1', groupId: 'g1', size: 1024, duration: 80, progress: 0, lastViewedAt: null, width: 1920, height: 1080, favorite: false, state: 'ready', missing: false, coverType: 'image/jpeg', coverVersion: 1, tags: [] },
    { id: 'a2', title: '全部视频2', groupId: 'g1', size: 2048, duration: 120, progress: 0, lastViewedAt: null, width: 720, height: 1280, favorite: false, state: 'ready', missing: false, coverType: 'image/jpeg', coverVersion: 1, tags: [] }
  ];
  let recentItems = [allItems[0]];
  const f = runBatch1App({
    apiImpl: async path => {
      calls.push(path);
      if (path === '/api/library') return { stats: { total: allItems.length, favorites: 0, ungrouped: 0, bytes: 6144 }, groups: [{ id: 'g1', name: '合集', count: allItems.length }], tags: [], warnings: [] };
      if (path.includes('view=recent')) return { items: recentItems, total: recentItems.length, page: 1, pages: 1 };
      if (path.startsWith('/api/videos?')) return { items: allItems, total: allItems.length, page: 1, pages: 1 };
      return { ok: true };
    }
  });

  // 1. 「全部」视图展示全部视频巨幕：排除已有 lastViewedAt 的最近观看视频，不显示续播文案/进度条，且不请求 view=recent
  await f.probe.refresh();
  assert.equal(calls.some(p => p.includes('view=recent')), false);
  assert.equal(f.body.classList.contains('is-stage-mode'), true);
  assert.equal(f.element('continue-hero').getAttribute('aria-label'), '全部视频巨幕');
  assert.equal(f.element('hero-title').textContent, '全部新片1');
  assert.equal(f.element('hero-eyebrow').textContent, '全部视频 · 0:10');
  assert.equal(f.element('hero-progress-wrap').hidden, true);
  assert.equal(f.element('hero-play-label').textContent, '立即播放');
  assert.equal(f.element('hero-collapsed-play').textContent, '立即播放');
  assert.doesNotMatch(f.element('hero-recent-strip').innerHTML, /data-hero-pick="r1"/);
  assert.equal(f.element('hero-collapse-label').textContent, '收起头区 · 查看全部影片');
  assert.equal(f.element('hero-total-count').textContent, '(3)');
  assert.equal(f.element('hero-expand').textContent, '展开全部巨幕 ↓');

  // 收起全部巨幕后，「全部」的折叠记忆写入 yingku.heroCollapsed
  f.element('hero-collapse').onclick({});
  assert.equal(f.body.classList.contains('is-stage-mode'), false);
  assert.equal(f.element('hero-collapsed-info').textContent, '全部视频：全部新片1');
  assert.deepEqual(f.writes.at(-1), ['yingku.heroCollapsed', '1']);

  // 2. 切至「最近」视图：进入「最近观看巨幕」，展示最近续播片并按进度静音预览
  await f.element('primary-nav').onclick({ target: { closest: sel => sel === '[data-view]' ? { dataset: { view: 'recent' } } : null } });
  assert.equal(f.body.classList.contains('is-stage-mode'), true);
  assert.equal(f.recentNavBtn.classList.contains('active'), true);
  assert.equal(f.allNavBtn.classList.contains('active'), false);
  assert.equal(f.element('continue-hero').getAttribute('aria-label'), '最近观看巨幕');
  assert.equal(f.element('hero-title').textContent, '最近续播片');
  assert.match(f.element('hero-eyebrow').textContent, /^继续观看/);
  assert.equal(f.element('hero-progress-wrap').hidden, false);
  assert.equal(f.element('hero-progress-fill').style.width, '35%');
  assert.equal(f.element('hero-play-label').textContent, '继续播放');
  assert.equal(f.element('hero-collapsed-play').textContent, '继续播放');
  assert.equal(f.element('hero-collapse-label').textContent, '收起头区 · 查看最近观看');
  assert.equal(f.element('hero-total-count').textContent, '(1)');
  assert.equal(f.element('hero-expand').textContent, '展开续播头区 ↓');

  const recentVideo = f.element('hero-preview-video');
  await new Promise(r => setTimeout(r, 240));
  assert.equal(recentVideo.src, '/media/r1');
  recentVideo.duration = 100;
  recentVideo.onloadedmetadata();
  assert.equal(recentVideo.currentTime, 35);

  // 3. 在「最近」视图再次点击顶栏「最近」收起为最近观看列表，再点切回巨幕，且折叠记忆独立于「全部」
  await f.element('primary-nav').onclick({ target: { closest: sel => sel === '[data-view]' ? { dataset: { view: 'recent' } } : null } });
  assert.equal(f.body.classList.contains('is-stage-mode'), false);
  assert.equal(f.recentNavBtn.classList.contains('active'), true);
  assert.equal(f.element('continue-hero-collapsed').hidden, false);
  assert.match(f.element('hero-collapsed-info').textContent, /^继续观看：最近续播片/);
  assert.deepEqual(f.writes.at(-1), ['yingku.recentHeroCollapsed', '1']);
  await f.element('primary-nav').onclick({ target: { closest: sel => sel === '[data-view]' ? { dataset: { view: 'recent' } } : null } });
  assert.equal(f.body.classList.contains('is-stage-mode'), true);
  assert.deepEqual(f.writes.at(-1), ['yingku.recentHeroCollapsed', '0']);

  // 切回「全部」依然保持刚才收起的状态；再展开并验证「全部视频均已看过」的兜底排序也不选最近刚看过的那条
  await f.element('primary-nav').onclick({ target: { closest: sel => sel === '[data-view]' ? { dataset: { view: 'all' } } : null } });
  assert.equal(f.body.classList.contains('is-stage-mode'), false);
  f.element('hero-expand').onclick();
  allItems = [
    { id: 'r1', title: '最近续播片', groupId: 'g1', size: 3072, duration: 100, progress: 35, lastViewedAt: 2000, width: 1920, height: 1080, favorite: false, state: 'ready', missing: false, coverType: 'image/jpeg', coverVersion: 2, tags: [] },
    { id: 'a1', title: '较早看过的全部视频', groupId: 'g1', size: 1024, duration: 80, progress: 0, lastViewedAt: 1000, width: 1920, height: 1080, favorite: false, state: 'ready', missing: false, coverType: 'image/jpeg', coverVersion: 1, tags: [] }
  ];
  f.probe.state.heroSelectedByView.all = null;
  await f.probe.refresh();
  assert.equal(f.element('hero-title').textContent, '较早看过的全部视频');

  // 4. 若「最近」视图没有观看记录，则自动退出巨幕显示空状态
  recentItems = [];
  await f.element('primary-nav').onclick({ target: { closest: sel => sel === '[data-view]' ? { dataset: { view: 'recent' } } : null } });
  assert.equal(f.body.classList.contains('is-stage-mode'), false);
  assert.equal(f.element('continue-hero').hidden, true);
  assert.equal(f.element('continue-hero-collapsed').hidden, true);
  assert.equal(f.element('empty-title').textContent, '还没有观看记录');
});

test('app.js 支持手机端极简 Dock、顶部搜索展开、更多底部抽屉、筛选清除条及巨幕左右轻滑切集', async () => {
  const items = [
    { id: 'm1', title: '极简片1', groupId: 'g1', size: 1024, duration: 60, progress: 0, lastViewedAt: null, width: 720, height: 1280, favorite: true, state: 'ready', missing: false, coverType: 'image/jpeg', coverVersion: 1, tags: ['旅拍'] },
    { id: 'm2', title: '极简片2', groupId: 'g1', size: 2048, duration: 90, progress: 0, lastViewedAt: null, width: 720, height: 1280, favorite: false, state: 'ready', missing: false, coverType: 'image/jpeg', coverVersion: 1, tags: [] }
  ];
  const f = runBatch1App({
    innerWidth: 390,
    coarsePointer: true,
    apiImpl: async path => {
      if (path === '/api/library') return { stats: { total: 2, favorites: 1, ungrouped: 0, bytes: 3072 }, groups: [{ id: 'g1', name: '影集', count: 2 }], tags: [{ tag: '旅拍', count: 1 }], warnings: [] };
      if (path.includes('view=favorites')) return { items: [items[0]], total: 1, page: 1, pages: 1 };
      if (path.startsWith('/api/videos?')) return { items, total: items.length, page: 1, pages: 1 };
      return { ok: true };
    }
  });

  for (const id of ['groups-popover', 'reel-popover', 'filter-popover', 'mobile-more-sheet']) f.document.getElementById(id).hidden = true;
  await f.probe.refresh();

  // 1. 底部 Dock「全部」再点互斥收起/展开巨幕，点「刷片」启动竖屏刷视频
  assert.equal(f.body.classList.contains('is-stage-mode'), true);
  assert.equal(f.dockBtns[0].classList.contains('active'), true);
  await f.element('mobile-dock').onclick({ target: { closest: sel => sel === '[data-mobile-view]' ? { dataset: { mobileView: 'all' } } : null } });
  assert.equal(f.body.classList.contains('is-stage-mode'), false);
  await f.element('mobile-dock').onclick({ target: { closest: sel => sel === '[data-mobile-view]' ? { dataset: { mobileView: 'all' } } : null } });
  assert.equal(f.body.classList.contains('is-stage-mode'), true);
  await f.element('mobile-dock').onclick({ target: { closest: sel => sel === '[data-mobile-reel]' ? {} : null } });
  assert.deepEqual(f.reelOpens, ['portrait']);

  // 2. 巨幕左右滑动手势切换上一条 / 下一条
  const hero = f.element('continue-hero');
  const firstMobileTitle = f.probe.state.heroCandidates[0].title;
  const secondMobileTitle = f.probe.state.heroCandidates[1].title;
  assert.equal(f.element('hero-title').textContent, firstMobileTitle);
  for (const fn of hero.listeners.touchstart || []) fn({ touches: [{ clientX: 260, clientY: 300 }] });
  for (const fn of hero.listeners.touchend || []) fn({ changedTouches: [{ clientX: 120, clientY: 305 }] });
  assert.equal(f.element('hero-title').textContent, secondMobileTitle);

  // 3. 更多底部抽屉：打开抽屉、切换竖屏筛选同步顶部状态条并收起抽屉、一键清除筛选
  f.element('mobile-more-trigger').onclick({});
  assert.equal(f.element('mobile-more-sheet').hidden, false);
  assert.equal(f.body.classList.contains('mobile-sheet-open'), true);
  await f.element('mobile-more-sheet').onclick({
    target: { closest: sel => sel === '[data-mobile-orientation]' ? { dataset: { mobileOrientation: 'portrait' } } : null }
  });
  assert.equal(f.element('mobile-more-sheet').hidden, true);
  assert.equal(f.probe.state.orientation, 'portrait');
  assert.equal(f.element('mobile-active-strip').hidden, false);
  assert.equal(f.element('mobile-active-label').textContent, '竖屏');
  assert.equal(f.element('mobile-more-trigger').classList.contains('has-dot'), true);

  // 4. 通过抽屉跳转「分组」浮层并测试顶部搜索展开/取消与清除条
  f.element('mobile-more-trigger').onclick({});
  await f.element('mobile-more-sheet').onclick({
    target: { closest: sel => sel === '#mobile-sheet-groups' ? {} : null }
  });
  assert.equal(f.element('mobile-more-sheet').hidden, true);
  assert.equal(f.element('groups-popover').hidden, false);

  f.element('mobile-search-toggle').onclick();
  assert.equal(f.body.classList.contains('mobile-search-open'), true);
  f.element('mobile-search-cancel').onclick();
  assert.equal(f.body.classList.contains('mobile-search-open'), false);

  await f.element('mobile-active-clear').onclick();
  assert.equal(f.probe.state.orientation, '');
  assert.equal(f.element('mobile-active-strip').hidden, true);
  assert.equal(f.element('mobile-more-trigger').classList.contains('has-dot'), false);
});

test('app.js 电脑端「全部巨幕」只选横屏、手机端只选竖屏，支持尺寸跨界切换与缺省兜底', async () => {
  const p1 = { id: 'p1', title: '竖屏视频A', groupId: 'g1', size: 1024, duration: 60, progress: 0, lastViewedAt: null, width: 720, height: 1280, favorite: true, state: 'ready', missing: false, coverType: 'image/jpeg', coverVersion: 1, tags: [] };
  const l1 = { id: 'l1', title: '横屏视频B', groupId: 'g1', size: 2048, duration: 90, progress: 0, lastViewedAt: null, width: 1920, height: 1080, favorite: false, state: 'ready', missing: false, coverType: 'image/jpeg', coverVersion: 1, tags: [] };
  const l2 = { id: 'l2', title: '横屏视频C', groupId: 'g1', size: 2048, duration: 90, progress: 0, lastViewedAt: null, width: 1920, height: 1080, favorite: true, state: 'ready', missing: false, coverType: 'image/jpeg', coverVersion: 1, tags: [] };
  const p2 = { id: 'p2', title: '竖屏视频D', groupId: 'g1', size: 1024, duration: 60, progress: 0, lastViewedAt: null, width: 720, height: 1280, favorite: false, state: 'ready', missing: false, coverType: 'image/jpeg', coverVersion: 1, tags: [] };
  const makeApi = (allItems, calls) => async path => {
    calls.push(path);
    if (path === '/api/library') return { stats: { total: allItems.length, favorites: allItems.filter(v => v.favorite).length, ungrouped: 0, bytes: 4096 }, groups: [], tags: [], warnings: [] };
    if (path.includes('orientation=landscape')) {
      const list = allItems.filter(v => v.width >= v.height);
      return { items: list, total: list.length, page: 1, pages: 1 };
    }
    if (path.includes('orientation=portrait')) {
      const list = allItems.filter(v => v.height > v.width);
      return { items: list, total: list.length, page: 1, pages: 1 };
    }
    if (path.includes('view=favorites')) {
      const list = allItems.filter(v => v.favorite);
      return { items: list, total: list.length, page: 1, pages: 1 };
    }
    if (path.includes('view=recent')) return { items: [p1, l1], total: 2, page: 1, pages: 1 };
    if (path.startsWith('/api/videos?')) return { items: allItems, total: allItems.length, page: 1, pages: 1 };
    return { ok: true };
  };

  // 1. 电脑端（1440px）全部巨幕：即使列表第一条是竖屏 p1，也只挑横屏 l1/l2，并请求 orientation=landscape&sort=random（不请求 view=recent）
  const desktopCalls = [];
  const desktop = runBatch1App({ innerWidth: 1440, apiImpl: makeApi([p1, l1, l2, p2], desktopCalls) });
  await desktop.probe.refresh();
  assert.equal(desktopCalls.some(p => p.includes('orientation=landscape') && p.includes('sort=random')), true);
  assert.equal(desktopCalls.some(p => p.includes('view=recent')), false);
  assert.deepEqual([...desktop.probe.state.heroCandidates.map(v => v.id)].sort(), ['l1', 'l2']);
  assert.equal(desktop.element('continue-hero').classList.contains('is-portrait'), false);

  // 收藏与最近视图仍允许横竖屏混排
  await desktop.element('primary-nav').onclick({ target: { closest: sel => sel === '[data-view]' ? { dataset: { view: 'favorites' } } : null } });
  assert.deepEqual([...desktop.probe.state.heroCandidates.map(v => v.id)], ['p1', 'l2']);

  // 切回全部，当窗口缩小跨过 820px 到手机宽度时自动切换为竖屏全部巨幕
  await desktop.element('primary-nav').onclick({ target: { closest: sel => sel === '[data-view]' ? { dataset: { view: 'all' } } : null } });
  assert.equal(['l1', 'l2'].includes(desktop.probe.state.heroVideo.id), true);
  desktop.window.innerWidth = 390;
  for (const fn of desktop.winListeners.resize || []) fn();
  await new Promise(r => setImmediate(r));
  assert.deepEqual([...desktop.probe.state.heroCandidates.map(v => v.id)].sort(), ['p1', 'p2']);
  assert.equal(desktop.element('continue-hero').classList.contains('is-portrait'), true);

  // 2. 手机端（390px）全部巨幕：只挑竖屏视频
  const mobileCalls = [];
  const mobile = runBatch1App({ innerWidth: 390, coarsePointer: true, apiImpl: makeApi([l1, p1, p2], mobileCalls) });
  await mobile.probe.refresh();
  assert.equal(mobileCalls.some(p => p.includes('orientation=portrait') && p.includes('sort=random')), true);
  assert.deepEqual([...mobile.probe.state.heroCandidates.map(v => v.id)].sort(), ['p1', 'p2']);
  assert.equal(mobile.element('continue-hero').classList.contains('is-portrait'), true);

  // 3. 兜底：若片库完全没有匹配该设备方向的视频，不隐藏巨幕，回退展示已有视频
  const fallback = runBatch1App({ innerWidth: 1440, apiImpl: makeApi([p1, p2], []) });
  await fallback.probe.refresh();
  assert.equal(fallback.body.classList.contains('is-stage-mode'), true);
  assert.equal(['p1', 'p2'].includes(fallback.probe.state.heroVideo.id), true);
});

test('app.js 全部巨幕每次进入、刷新或重新展开都展示不同视频且收藏不跳片', async () => {
  const items = [
    { id: 'v1', title: '横屏片1', groupId: 'g1', size: 1024, duration: 60, progress: 0, lastViewedAt: null, width: 1920, height: 1080, favorite: false, state: 'ready', missing: false, coverType: 'image/jpeg', coverVersion: 1, tags: [] },
    { id: 'v2', title: '横屏片2', groupId: 'g1', size: 1024, duration: 60, progress: 0, lastViewedAt: null, width: 1920, height: 1080, favorite: true, state: 'ready', missing: false, coverType: 'image/jpeg', coverVersion: 1, tags: [] },
    { id: 'v3', title: '横屏片3', groupId: 'g1', size: 1024, duration: 60, progress: 0, lastViewedAt: null, width: 1920, height: 1080, favorite: false, state: 'ready', missing: false, coverType: 'image/jpeg', coverVersion: 1, tags: [] }
  ];
  const makeApi = () => async (path, method, body) => {
    if (path === '/api/library') return { stats: { total: 3, favorites: items.filter(v => v.favorite).length, ungrouped: 0, bytes: 3072 }, groups: [], tags: [], warnings: [] };
    if (path.includes('view=favorites')) {
      const favs = items.filter(v => v.favorite);
      return { items: favs, total: favs.length, page: 1, pages: 1 };
    }
    if (path.startsWith('/api/videos?')) return { items, total: 3, page: 1, pages: 1 };
    if (method === 'PATCH' && path.startsWith('/api/videos/')) {
      const id = path.split('/').pop();
      const target = items.find(v => v.id === id);
      if (target && typeof body?.favorite === 'boolean') target.favorite = body.favorite;
      return { ok: true };
    }
    return { ok: true };
  };

  // 1. 共享本地存储模拟连续 3 次刷新/重新进入：依次播完 3 条不重样，第 4 次仍与第 3 次不同
  const sharedStorage = new Map();
  const seenInCycle = [];
  for (let i = 0; i < 4; i++) {
    const app = runBatch1App({ storage: sharedStorage, apiImpl: makeApi() });
    await app.probe.refresh();
    seenInCycle.push(app.probe.state.heroVideo.id);
  }
  assert.equal(new Set(seenInCycle.slice(0, 3)).size, 3);
  assert.notEqual(seenInCycle[3], seenInCycle[2]);

  // 2. 同一次会话内：收起后重新展开全部巨幕保持同一视频，并保留折叠写入作为末条存储记录
  const app = runBatch1App({ storage: new Map(), apiImpl: makeApi() });
  await app.probe.refresh();
  const initialId = app.probe.state.heroVideo.id;
  app.element('hero-collapse').onclick({});
  app.element('hero-expand').onclick();
  const expandedId = app.probe.state.heroVideo.id;
  assert.equal(expandedId, initialId);
  assert.deepEqual(app.writes.at(-1), ['yingku.heroCollapsed', '0']);

  // 3. 在当前巨幕点击收藏不会跳片；同会话切换去收藏再切回全部也保持同一视频（仅刷新网页才换新视频）
  await app.element('hero-favorite').onclick({});
  assert.equal(app.probe.state.heroVideo.id, expandedId);
  await app.element('primary-nav').onclick({ target: { closest: sel => sel === '[data-view]' ? { dataset: { view: 'favorites' } } : null } });
  await app.element('primary-nav').onclick({ target: { closest: sel => sel === '[data-view]' ? { dataset: { view: 'all' } } : null } });
  assert.equal(app.probe.state.heroVideo.id, expandedId);
});

test('app.js 手机端支持巨幕上滑收起、列表回顶后再下拉展开，桌面端与未回顶连续滑动不误触', async () => {
  const items = [
    { id: 'v1', title: '竖屏视频一', groupId: 'g1', size: 1024, duration: 60, progress: 0, lastViewedAt: null, width: 720, height: 1280, favorite: false, state: 'ready', missing: false, coverType: 'image/jpeg', coverVersion: 1, tags: [] },
    { id: 'v2', title: '竖屏视频二', groupId: 'g1', size: 2048, duration: 90, progress: 0, lastViewedAt: null, width: 720, height: 1280, favorite: false, state: 'ready', missing: false, coverType: 'image/jpeg', coverVersion: 1, tags: [] }
  ];
  const makeFixture = (opts = {}) => runBatch1App({
    ...opts,
    apiImpl: async path => {
      if (path === '/api/library') return { stats: { total: 2, favorites: 0, ungrouped: 0, bytes: 3072 }, groups: [], tags: [], warnings: [] };
      if (path.startsWith('/api/videos?')) return { items, total: 2, page: 1, pages: 1 };
      return { ok: true };
    }
  });

  const m = makeFixture({ innerWidth: 390, coarsePointer: true });
  for (const id of ['groups-popover', 'reel-popover', 'filter-popover', 'mobile-more-sheet']) m.document.getElementById(id).hidden = true;
  await m.probe.refresh();
  assert.equal(m.body.classList.contains('is-stage-mode'), true);

  // 打开抽屉等浮层时，上滑不收起巨幕
  m.body.classList.add('mobile-sheet-open');
  const hero = m.element('continue-hero');
  for (const fn of hero.listeners.touchstart || []) fn({ touches: [{ clientX: 200, clientY: 520 }] });
  for (const fn of hero.listeners.touchend || []) fn({ changedTouches: [{ clientX: 204, clientY: 400 }] });
  assert.equal(m.body.classList.contains('is-stage-mode'), true);
  m.body.classList.remove('mobile-sheet-open');

  // 1. 手机端在巨幕上滑 → 收起巨幕（且不切集）
  const beforeSwipeTitle = m.element('hero-title').textContent;
  for (const fn of hero.listeners.touchstart || []) fn({ touches: [{ clientX: 200, clientY: 520 }] });
  for (const fn of hero.listeners.touchend || []) fn({ changedTouches: [{ clientX: 205, clientY: 420 }] });
  assert.equal(m.body.classList.contains('is-stage-mode'), false);
  assert.equal(m.element('hero-title').textContent, beforeSwipeTitle);
  assert.deepEqual(m.writes.at(-1), ['yingku.heroCollapsed', '1']);

  // 2. 列表滚动条未在顶部时（scrollY = 240）向下滑 → 不展开巨幕
  m.window.scrollY = 240;
  for (const fn of m.docListeners.touchstart || []) fn({ touches: [{ clientX: 200, clientY: 220 }] });
  for (const fn of m.docListeners.touchend || []) fn({ changedTouches: [{ clientX: 204, clientY: 360 }] });
  assert.equal(m.body.classList.contains('is-stage-mode'), false);

  // 3. 从中间（scrollY = 120）一路滑回顶部（touchend 时 scrollY = 0）→ 同一次连续拖动不立即弹出巨幕
  m.window.scrollY = 120;
  for (const fn of m.docListeners.touchstart || []) fn({ touches: [{ clientX: 200, clientY: 220 }] });
  m.window.scrollY = 0;
  for (const fn of m.docListeners.touchend || []) fn({ changedTouches: [{ clientX: 202, clientY: 380 }] });
  assert.equal(m.body.classList.contains('is-stage-mode'), false);

  // 4. 已停在顶部（scrollY = 0）后再往下拉 → 展开巨幕
  for (const fn of m.docListeners.touchstart || []) fn({ touches: [{ clientX: 200, clientY: 220 }] });
  for (const fn of m.docListeners.touchend || []) fn({ changedTouches: [{ clientX: 204, clientY: 340 }] });
  assert.equal(m.body.classList.contains('is-stage-mode'), true);
  assert.deepEqual(m.writes.at(-1), ['yingku.heroCollapsed', '0']);

  // 5. 桌面端（1440px）上滑不误收起巨幕
  const d = makeFixture({ innerWidth: 1440, coarsePointer: false });
  for (const id of ['groups-popover', 'reel-popover', 'filter-popover', 'mobile-more-sheet']) d.document.getElementById(id).hidden = true;
  await d.probe.refresh();
  assert.equal(d.body.classList.contains('is-stage-mode'), true);
  const dHero = d.element('continue-hero');
  for (const fn of dHero.listeners.touchstart || []) fn({ touches: [{ clientX: 400, clientY: 520 }] });
  for (const fn of dHero.listeners.touchend || []) fn({ changedTouches: [{ clientX: 405, clientY: 400 }] });
  assert.equal(d.body.classList.contains('is-stage-mode'), true);

  // 6. mobile.css 包含防浏览器下拉刷新抢手势与巨幕全权接管手势的规则
  const mobileCss = readFileSync(new URL('../public/mobile.css', import.meta.url), 'utf8');
  assert.match(mobileCss, /html,\s*body\s*\{\s*overscroll-behavior-y:\s*contain/);
  assert.match(mobileCss, /body\.is-stage-mode\s+\.continue-hero\s*\{\s*touch-action:\s*none/);
});

test('app.js 与 mobile.css 为手机端卡片标记横竖方向并拉平 thumb-row 成紧凑双列零空白网格', async () => {
  const items = [
    { id: 'p1', title: '竖片1', groupId: 'g1', size: 1024, duration: 60, progress: 0, lastViewedAt: null, width: 720, height: 1280, favorite: false, state: 'ready', missing: false, coverType: 'image/jpeg', coverVersion: 1, tags: [] },
    { id: 'l1', title: '横片1', groupId: 'g1', size: 2048, duration: 90, progress: 0, lastViewedAt: null, width: 1920, height: 1080, favorite: false, state: 'ready', missing: false, coverType: 'image/jpeg', coverVersion: 1, tags: [] }
  ];
  const f = runBatch1App({
    innerWidth: 390,
    coarsePointer: true,
    apiImpl: async path => {
      if (path === '/api/library') return { stats: { total: 2, favorites: 0, ungrouped: 0, bytes: 3072 }, groups: [], tags: [], warnings: [] };
      if (path.startsWith('/api/videos?')) return { items, total: 2, page: 1, pages: 1 };
      return { ok: true };
    }
  });
  await f.probe.refresh();
  const gridHtml = f.element('video-grid').innerHTML;
  assert.match(gridHtml, /data-id="p1"[^>]*data-orient="portrait"/);
  assert.match(gridHtml, /data-id="l1"[^>]*data-orient="landscape"/);

  const mobileCss = readFileSync(new URL('../public/mobile.css', import.meta.url), 'utf8');
  assert.match(mobileCss, /\.video-grid\s*\{[\s\S]*?grid-auto-flow:\s*dense;/);
  assert.match(mobileCss, /\.video-grid\s+\.thumb-row\s*\{\s*display:\s*contents\s*!important;/);
  assert.match(mobileCss, /\.video-grid\s+\.video-card\[data-orient="landscape"\]\s*\{\s*grid-column:\s*1\s*\/\s*-1;/);
  assert.match(mobileCss, /\.video-grid\s+\.thumbnail\s*\{[\s\S]*?aspect-ratio:\s*3\s*\/\s*4\s*!important;/);
  assert.match(mobileCss, /\.video-grid\s+\.video-card\[data-orient="landscape"\]\s+\.thumbnail\s*\{\s*aspect-ratio:\s*16\s*\/\s*9\s*!important;/);
  assert.match(mobileCss, /\.video-grid\s+\.card-info\s*\{\s*min-height:\s*0;/);
  assert.match(mobileCss, /\.continue-hero\.is-quad-preview\s+\.hero-preview-quad\s*\{\s*gap:\s*0;/);
  assert.match(mobileCss, /\.continue-hero\.is-quad-preview\s+\.hero-preview-quad\s+video\s*\{[\s\S]*?object-fit:\s*cover;/);
  assert.match(mobileCss, /\.continue-hero:not\(\.is-portrait\)\.is-quad-preview\s+\.hero-preview-quad\s*\{\s*grid-template-columns:\s*1fr;\s*grid-template-rows:\s*repeat\(4,\s*minmax\(0,\s*1fr\)\);/);
});

test('Phase 1 动效：底部 Dock 滑移胶囊索引、卡片交错延迟、抽屉进出场与收藏心跳状态', async () => {
  const items = [
    { id: 'm1', title: '片一', groupId: 'g1', size: 1024, duration: 60, progress: 0, lastViewedAt: null, width: 720, height: 1280, favorite: false, state: 'ready', missing: false, coverType: 'image/jpeg', coverVersion: 1, tags: [] },
    { id: 'm2', title: '片二', groupId: 'g1', size: 1024, duration: 60, progress: 0, lastViewedAt: null, width: 720, height: 1280, favorite: true, state: 'ready', missing: false, coverType: 'image/jpeg', coverVersion: 1, tags: [] }
  ];
  const f = runBatch1App({
    innerWidth: 390,
    coarsePointer: true,
    animateHero: true,
    apiImpl: async (path, method) => {
      if (method === 'PATCH') return { ok: true };
      if (path === '/api/library') return { stats: { total: 2, favorites: 1, ungrouped: 0, bytes: 2048 }, groups: [{ id: 'g1', name: '合集', count: 2 }], tags: [], warnings: [] };
      if (path.includes('view=favorites')) return { items: [items[1]], total: 1, page: 1, pages: 1 };
      if (path.startsWith('/api/videos?')) return { items, total: 2, page: 1, pages: 1 };
      return { ok: true };
    }
  });
  for (const id of ['groups-popover', 'reel-popover', 'filter-popover', 'mobile-more-sheet']) f.document.getElementById(id).hidden = true;
  await f.probe.refresh();

  // 1. 卡片写入交错动画变量 --card-i，Dock 初始索引为 0
  assert.match(f.element('video-grid').innerHTML, /style="--card-i:0"/);
  assert.match(f.element('video-grid').innerHTML, /style="--card-i:1"/);
  assert.equal(f.element('mobile-dock').style['--dock-idx'], '0');
  assert.equal(f.element('mobile-dock').classList.contains('has-no-active'), false);

  // 切换到「收藏」后 Dock 滑移索引更新为 1
  await f.element('mobile-dock').onclick({ target: { closest: sel => sel === '[data-mobile-view]' ? { dataset: { mobileView: 'favorites' } } : null } });
  assert.equal(f.element('mobile-dock').style['--dock-idx'], '1');

  // 2. 更多底部抽屉打开加 is-open，关闭先进入 is-closing 并在 220ms 后真正 hidden
  f.element('mobile-more-trigger').onclick({});
  const sheet = f.element('mobile-more-sheet');
  assert.equal(sheet.hidden, false);
  assert.equal(sheet.classList.contains('is-open'), true);
  f.element('mobile-more-sheet').onclick({ target: sheet });
  assert.equal(sheet.classList.contains('is-open'), false);
  assert.equal(sheet.classList.contains('is-closing'), true);
  assert.equal(f.body.classList.contains('mobile-sheet-open'), false);
  await new Promise(r => setTimeout(r, 260));
  assert.equal(sheet.hidden, true);
  assert.equal(sheet.classList.contains('is-closing'), false);

  // 3. 切回「全部」点击巨幕收藏爱心触发心跳动效类 is-fav-pop（若当前片已收藏则先取消再点收藏）
  await f.element('mobile-dock').onclick({ target: { closest: sel => sel === '[data-mobile-view]' ? { dataset: { mobileView: 'all' } } : null } });
  if (f.probe.state.heroVideo?.favorite) f.probe.state.heroVideo.favorite = false;
  await f.element('hero-favorite').onclick({});
  assert.equal(f.element('hero-favorite').classList.contains('is-fav-pop'), true);

  // 4. 校验 HTML 与 CSS 规则到位
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const styles = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
  const mobile = readFileSync(new URL('../public/mobile.css', import.meta.url), 'utf8');
  assert.ok(html.includes('class="mobile-dock-pill"'));
  assert.match(styles, /@keyframes cardCascadeIn/);
  assert.match(styles, /@keyframes favHeartPop/);
  assert.match(styles, /@keyframes favHeartRing/);
  assert.match(mobile, /\.mobile-dock-pill\s*\{[\s\S]*?--dock-idx/);
  assert.match(mobile, /\.mobile-more-sheet\.is-open\s+\.mobile-sheet-panel\s*\{\s*transform:\s*translateY\(0\);/);
  assert.doesNotMatch(styles, /\.reel-dialog\s+\.reel-fav[^{]*\{[^}]*position:\s*relative/);
});

test('app.js 全部巨幕点赞收藏时原地更新，不因随机刷新闪没或中断预览', async () => {
  let randomCall = 0;
  const batchA = [
    { id: 'p1', title: '竖屏片一', groupId: 'g1', size: 1024, duration: 60, progress: 0, lastViewedAt: null, width: 720, height: 1280, favorite: false, state: 'ready', missing: false, coverType: 'image/jpeg', coverVersion: 1, tags: [] },
    { id: 'p2', title: '竖屏片二', groupId: 'g1', size: 1024, duration: 60, progress: 0, lastViewedAt: null, width: 720, height: 1280, favorite: false, state: 'ready', missing: false, coverType: 'image/jpeg', coverVersion: 1, tags: [] }
  ];
  const batchB = [
    { id: 'p3', title: '竖屏片三', groupId: 'g1', size: 1024, duration: 60, progress: 0, lastViewedAt: null, width: 720, height: 1280, favorite: false, state: 'ready', missing: false, coverType: 'image/jpeg', coverVersion: 1, tags: [] },
    { id: 'p4', title: '竖屏片四', groupId: 'g1', size: 1024, duration: 60, progress: 0, lastViewedAt: null, width: 720, height: 1280, favorite: false, state: 'ready', missing: false, coverType: 'image/jpeg', coverVersion: 1, tags: [] }
  ];
  let favCount = 0;
  const f = runBatch1App({
    innerWidth: 390,
    innerHeight: 844,
    coarsePointer: true,
    apiImpl: async (path, method, body) => {
      if (path === '/api/library') return { stats: { total: 4, favorites: favCount, ungrouped: 0, bytes: 4096 }, groups: [], tags: [], warnings: [] };
      if (method === 'PATCH' && path.startsWith('/api/videos/')) {
        const id = path.slice('/api/videos/'.length);
        const target = [...batchA, ...batchB].find(v => v.id === id);
        if (target && typeof body?.favorite === 'boolean') {
          if (target.favorite !== body.favorite) favCount += body.favorite ? 1 : -1;
          target.favorite = body.favorite;
        }
        return target;
      }
      if (path.includes('sort=random')) {
        randomCall++;
        return { items: randomCall === 1 ? batchA : batchB, total: 4, pages: 1 };
      }
      return { items: randomCall <= 1 ? batchA : batchB, total: 4, pages: 1 };
    }
  });
  await f.probe.refresh();
  const initialId = f.probe.state.heroVideo.id;
  assert.ok(['p1', 'p2'].includes(initialId));
  f.element('continue-hero').classList.add('is-previewing');

  // 点赞收藏：当前巨幕不切走、不重新随机、不中断预览，且状态和计数同步更新
  await f.element('hero-favorite').onclick({});
  assert.equal(f.probe.state.heroVideo.id, initialId);
  assert.equal(f.probe.state.heroVideo.favorite, true);
  assert.equal(f.element('hero-favorite').classList.contains('is-favorite'), true);
  assert.equal(f.element('favorite-count').textContent, 1);
  assert.equal(f.element('continue-hero').classList.contains('is-previewing'), true);
  assert.equal(randomCall, 1);

  // 即使后续外部触发 refresh 且 random 返回全新一批不含 initialId，也不丢当前巨幕视频
  await f.probe.refresh({ syncUrl: false });
  assert.equal(f.probe.state.heroVideo.id, initialId);
});

test('app.js 全部巨幕多段精彩片段预览：跳过片头片尾、防陈旧 timeupdate 连跳、切段淡入淡出与短片兜底', async () => {
  // 1. 验证 buildHeroHighlightClips 在长/中/短/超短/非法时长下的分段与不重叠约束
  const helperApp = runBatch1App();
  const { buildHeroHighlightClips } = helperApp.probe;
  for (const dur of [24, 60, 100, 360]) {
    const clips = buildHeroHighlightClips(dur);
    assert.equal(clips.length, 4, `dur=${dur} 应生成 4 段精彩片段`);
    assert.ok(clips[0].start > 0, `dur=${dur} 首段应跳过 0s`);
    for (let i = 0; i < clips.length; i++) {
      assert.ok(clips[i].end > clips[i].start, `dur=${dur} clip ${i} end > start`);
      assert.ok(clips[i].end < dur, `dur=${dur} clip ${i} 应严格小于总时长`);
      if (i > 0) assert.ok(clips[i].start >= clips[i - 1].end, `dur=${dur} 相邻片段不可重叠`);
    }
  }
  for (const dur of [10, 15, 23.5]) {
    const clips = buildHeroHighlightClips(dur);
    assert.equal(clips.length, 3, `dur=${dur} 应生成 3 段精彩片段`);
    assert.ok(clips[0].start > 0);
    for (let i = 0; i < clips.length; i++) {
      assert.ok(clips[i].end > clips[i].start && clips[i].end < dur);
      if (i > 0) assert.ok(clips[i].start >= clips[i - 1].end);
    }
  }
  for (const dur of [4, 6, 8, 9.5]) {
    const clips = buildHeroHighlightClips(dur);
    assert.ok(clips.length >= 1 && clips.length <= 2, `dur=${dur} 应生成 1-2 段`);
    assert.ok(clips[0].start > 1, `dur=${dur} 应从 1s 之后起播`);
    for (let i = 0; i < clips.length; i++) {
      assert.ok(clips[i].end > clips[i].start && clips[i].end < dur);
      if (i > 0) assert.ok(clips[i].start >= clips[i - 1].end);
    }
  }
  assert.deepEqual(JSON.parse(JSON.stringify(buildHeroHighlightClips(3))), [{ start: 0, end: 3 }]);
  assert.deepEqual(JSON.parse(JSON.stringify(buildHeroHighlightClips(0))), [{ start: 0, end: 20 }]);
  assert.deepEqual(JSON.parse(JSON.stringify(buildHeroHighlightClips(NaN))), [{ start: 0, end: 20 }]);

  // 2. 长片（100s）在「全部」巨幕中跳过 0s 轮播 4 段、忽略 seek 期间陈旧 timeupdate、切换淡出与收起清理
  const makeFixture = (item, opts = {}) => runBatch1App({
    ...opts,
    apiImpl: async path => {
      if (path === '/api/library') return { stats: { total: 1, favorites: 0, ungrouped: 0, bytes: 2048 }, groups: [], tags: [], warnings: [] };
      if (path.startsWith('/api/videos?')) return { items: [item], total: 1, page: 1, pages: 1 };
      return { ok: true };
    }
  });

  const longItem = { id: 'hl100', title: '长片精彩集锦', groupId: 'g1', size: 2048, duration: 100, progress: 0, lastViewedAt: null, width: 1920, height: 1080, favorite: false, state: 'ready', missing: false, coverType: 'image/jpeg', coverVersion: 1, tags: [] };
  const fLong = makeFixture(longItem, { animateHero: true });
  await fLong.probe.refresh();
  assert.equal(fLong.element('hero-preview-text').textContent, '精彩片段预览中');

  const longHero = fLong.element('continue-hero'), longVideo = fLong.element('hero-preview-video');
  await new Promise(r => setTimeout(r, 240));
  assert.equal(longVideo.src, '/media/hl100');
  longVideo.duration = 100;
  longVideo.onloadedmetadata();
  const expectedLongClips = fLong.probe.buildHeroHighlightClips(100);
  assert.equal(expectedLongClips.length, 4);
  assert.ok(longVideo.currentTime > 0);
  assert.equal(longVideo.currentTime, expectedLongClips[0].start);
  assert.equal(fLong.element('hero-preview-text').textContent, '精彩片段 1 / 4');
  assert.equal(longVideo.classList.contains('is-clip-fading'), false);

  // seek 未完成期间的陈旧 timeupdate 不应连跳到下一段
  longVideo.currentTime = expectedLongClips[0].end + 5;
  longVideo.ontimeupdate();
  assert.equal(fLong.element('hero-preview-text').textContent, '精彩片段 1 / 4');

  // 完成 seek 后进入预览态，依次轮播第 2、3、4 段再回到第 1 段
  await longVideo.onseeked();
  assert.equal(longHero.classList.contains('is-previewing'), true);
  assert.equal(longVideo.classList.contains('is-clip-fading'), false);

  for (let next = 1; next < 4; next++) {
    longVideo.currentTime = expectedLongClips[next - 1].end + 0.1;
    longVideo.ontimeupdate();
    assert.equal(longVideo.currentTime, expectedLongClips[next].start);
    assert.equal(longVideo.classList.contains('is-clip-fading'), true);
    assert.equal(fLong.element('hero-preview-text').textContent, `精彩片段 ${next + 1} / 4`);
    // 切段 seek 途中再来一次陈旧 timeupdate 仍被拦截
    longVideo.currentTime = expectedLongClips[next].end + 2;
    longVideo.ontimeupdate();
    assert.equal(fLong.element('hero-preview-text').textContent, `精彩片段 ${next + 1} / 4`);
    await longVideo.onseeked();
    assert.equal(longVideo.classList.contains('is-clip-fading'), false);
  }

  // 第 4 段触发 ended 时循环回第 1 段，同样淡出并在 onseeked 清除
  longVideo.onended();
  assert.equal(longVideo.currentTime, expectedLongClips[0].start);
  assert.equal(longVideo.classList.contains('is-clip-fading'), true);
  assert.equal(fLong.element('hero-preview-text').textContent, '精彩片段 1 / 4');

  // 若在切段淡出中途收起巨幕，stopHeroPreview 必须清除 is-clip-fading 防止下次预览发暗
  fLong.element('hero-collapse').onclick({});
  assert.equal(longVideo.classList.contains('is-clip-fading'), false);
  assert.equal(longHero.classList.contains('is-previewing'), false);

  // 3. 减弱动效模式（animateHero: false）切段仍正常轮播，但不加 is-clip-fading
  const fReduced = makeFixture(longItem, { animateHero: false });
  await fReduced.probe.refresh();
  const rVideo = fReduced.element('hero-preview-video');
  await new Promise(r => setTimeout(r, 240));
  rVideo.duration = 100;
  rVideo.onloadedmetadata();
  await rVideo.onseeked();
  rVideo.currentTime = expectedLongClips[0].end + 0.1;
  rVideo.ontimeupdate();
  assert.equal(rVideo.currentTime, expectedLongClips[1].start);
  assert.equal(rVideo.classList.contains('is-clip-fading'), false);

  // 4. 中短片（15s）同样跳过 0s 并在 3 个精彩片段之间轮播
  const shortItem = { id: 'hl15', title: '15秒短片', groupId: 'g1', size: 1024, duration: 15, progress: 0, lastViewedAt: null, width: 1920, height: 1080, favorite: false, state: 'ready', missing: false, coverType: 'image/jpeg', coverVersion: 1, tags: [] };
  const fShort = makeFixture(shortItem, { animateHero: true });
  await fShort.probe.refresh();
  const sVideo = fShort.element('hero-preview-video');
  await new Promise(r => setTimeout(r, 240));
  sVideo.duration = 15;
  sVideo.onloadedmetadata();
  const expectedShortClips = fShort.probe.buildHeroHighlightClips(15);
  assert.equal(expectedShortClips.length, 3);
  assert.ok(sVideo.currentTime > 0);
  assert.equal(sVideo.currentTime, expectedShortClips[0].start);
  assert.equal(fShort.element('hero-preview-text').textContent, '精彩片段 1 / 3');
  await sVideo.onseeked();
  sVideo.currentTime = expectedShortClips[0].end + 0.1;
  sVideo.ontimeupdate();
  assert.equal(sVideo.currentTime, expectedShortClips[1].start);
  assert.equal(fShort.element('hero-preview-text').textContent, '精彩片段 2 / 3');

  // 5. 超短片（<4s）安全回退从 0s 播放，不抛错且不出现 1 / 1 计数
  const tinyItem = { id: 'hl3', title: '3秒超短片', groupId: 'g1', size: 512, duration: 3, progress: 0, lastViewedAt: null, width: 1920, height: 1080, favorite: false, state: 'ready', missing: false, coverType: 'image/jpeg', coverVersion: 1, tags: [] };
  const fTiny = makeFixture(tinyItem, { animateHero: true });
  await fTiny.probe.refresh();
  const tHero = fTiny.element('continue-hero'), tVideo = fTiny.element('hero-preview-video');
  await new Promise(r => setTimeout(r, 240));
  tVideo.duration = 3;
  assert.doesNotThrow(() => {
    tVideo.onloadedmetadata();
    tVideo.currentTime = 3;
    tVideo.ontimeupdate();
    tVideo.onended();
  });
  await Promise.resolve();
  assert.equal(tVideo.currentTime, 0);
  assert.equal(tHero.classList.contains('is-previewing'), true);
  assert.equal(fTiny.element('hero-preview-text').textContent, '精彩片段预览中');
  assert.equal(tVideo.classList.contains('is-clip-fading'), false);

  // 6. styles.css：预览开始后封面隐藏；切段淡变不降低视频不透明度（避免露出封面），且样式唯一并位于竖屏规则之后
  const styles = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
  const fadeRule = '.continue-hero.is-previewing .hero-preview-video.is-clip-fading{opacity:1;filter:brightness(.78)}';
  const fadeMatches = styles.match(/\.continue-hero\.is-previewing \.hero-preview-video\.is-clip-fading\{[^}]*\}/g) || [];
  assert.equal(fadeMatches.length, 1);
  assert.equal(fadeMatches[0], fadeRule);
  assert.ok(styles.indexOf(fadeRule) > styles.indexOf('.continue-hero.is-portrait.is-previewing .hero-preview-video{opacity:1}'));
  assert.match(styles, /\.continue-hero\.is-previewing \.hero-bg-img,\s*\.continue-hero\.is-portrait\.is-previewing \.hero-bg-img\{opacity:0\}/);
  assert.match(styles, /\.hero-bg-img,\.hero-preview-video\{[^}]*filter \.18s ease/);
});

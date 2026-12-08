// 手机端「预览」按钮的端到端测试。
// 长按会和手机系统手势打架（浏览器/系统先弹自己的菜单），所以改成封面右上角一个明确的按钮。
// 这里用无头 Chrome 的手机视口 + 真实触摸点击，验证：按钮存在且够大、点了出预览、再点收起、不误开播放器。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { withHarness, VIEWPORTS, CHROME } from './helpers/mobile-harness.mjs';

const skip = existsSync(CHROME) ? false : '本机没有 Chrome，跳过手机端渲染测试';
const PHONE = VIEWPORTS.find(v => v.name.includes('390')) || VIEWPORTS[0];

const touch = (h, type, x, y) => h.send('Input.dispatchTouchEvent', {
  type, touchPoints: type === 'touchEnd' ? [] : [{ x, y, radiusX: 10, radiusY: 10, force: 1 }]
});

async function tap(h, selector) {
  const box = JSON.parse(await h.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return JSON.stringify(null);
    const r = el.getBoundingClientRect();
    return JSON.stringify({ x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: Math.round(r.width), h: Math.round(r.height) });
  })()`));
  if (!box) throw new Error(`找不到 ${selector}`);
  await touch(h, 'touchStart', box.x, box.y);
  await h.sleep(60);
  await touch(h, 'touchEnd', box.x, box.y);
  return box;
}

test('手机上点封面的预览按钮出 2×2 预览，再点收起，且不打开播放器', { skip }, async () => {
  await withHarness(async h => {
    await h.setViewport(PHONE);
    // 用真实短视频（合成库的占位文件没时长，预览会自动退出）
    const id = await h.uploadSyntheticVideo({ width: 320, height: 180, seconds: 6 });
    await h.navigate('/');
    await h.sleep(600);

    // ---- 按钮必须存在、可见、够大 ----
    const button = JSON.parse(await h.evaluate(`(() => {
      const b = document.querySelector('.thumbnail[data-play="${id}"] .card-preview');
      if (!b) return JSON.stringify({ found: false });
      const r = b.getBoundingClientRect();
      const cs = getComputedStyle(b);
      return JSON.stringify({
        found: true,
        w: Math.round(r.width), h: Math.round(r.height),
        visible: r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none',
        inThumb: Boolean(b.closest('.thumbnail')),
        label: b.getAttribute('aria-label')
      });
    })()`));
    assert.equal(button.found, true, '封面右上角应有预览按钮');
    assert.equal(button.visible, true, '预览按钮必须可见');
    assert.ok(button.h >= 44 && button.w >= 44, `按钮要不小于 44px，实际 ${button.w}x${button.h}`);
    assert.match(String(button.label), /预览/, '按钮要有无障碍名称');

    // ---- 点一下：出预览 ----
    await tap(h, `.thumbnail[data-play="${id}"] .card-preview`);
    await h.sleep(900);

    const during = JSON.parse(await h.evaluate(`JSON.stringify({
      grids: document.querySelectorAll('.preview-grid').length,
      cells: document.querySelectorAll('.preview-grid > video').length,
      muted: [...document.querySelectorAll('.preview-grid > video')].every(v => v.muted),
      playing: [...document.querySelectorAll('.preview-grid > video')].every(v => !v.paused),
      marked: Boolean(document.querySelector('.thumbnail.is-previewing')),
      pressed: document.querySelector('.thumbnail[data-play="${id}"] .card-preview')?.getAttribute('aria-pressed'),
      playerOpen: Boolean(document.querySelector('dialog[open]'))
    })`));
    assert.equal(during.grids, 1, '点按钮应出现预览区');
    assert.equal(during.cells, 4, '预览应为 2×2 四格');
    assert.equal(during.muted, true, '预览必须静音');
    assert.equal(during.playing, true, '四格都应真的在播放（不能停在第一帧）');
    assert.equal(during.marked, true);
    assert.equal(during.pressed, 'true', '按钮应显示为已选中');
    assert.equal(during.playerOpen, false, '点预览按钮不能顺带打开播放器');

    // ---- 尺寸要适配手机屏幕 ----
    const size = JSON.parse(await h.evaluate(`(() => {
      const grid = document.querySelector('.preview-grid');
      const card = grid.closest('.thumbnail');
      const g = grid.getBoundingClientRect(), c = card.getBoundingClientRect();
      return JSON.stringify({
        vw: innerWidth, vh: innerHeight,
        cardW: Math.round(c.width), cardH: Math.round(c.height),
        w: Math.round(g.width), h: Math.round(g.height),
        left: Math.round(g.left), top: Math.round(g.top), right: Math.round(g.right), bottom: Math.round(g.bottom)
      });
    })()`));
    assert.ok(size.left >= 0 && size.top >= 0, '预览不能出屏（左上）');
    assert.ok(size.right <= size.vw + 1 && size.bottom <= size.vh + 1, '预览不能出屏（右下）');
    assert.ok(size.w >= size.cardW && size.h >= size.cardH, `预览不应比卡片小：预览 ${size.w}x${size.h} 卡片 ${size.cardW}x${size.cardH}`);

    // ---- 再点一下：收起 ----
    await tap(h, `.thumbnail[data-play="${id}"] .card-preview`);
    await h.sleep(500);
    const after = JSON.parse(await h.evaluate(`JSON.stringify({
      grids: document.querySelectorAll('.preview-grid').length,
      playerOpen: Boolean(document.querySelector('dialog[open]'))
    })`));
    assert.equal(after.grids, 0, '再点一次应收起预览');
    assert.equal(after.playerOpen, false, '收起时也不能打开播放器');

    // ---- 点封面本身仍然要能播放 ----
    await tap(h, `.thumbnail[data-play="${id}"]`);
    await h.sleep(900);
    const tapped = JSON.parse(await h.evaluate(`JSON.stringify({ playerOpen: Boolean(document.querySelector('dialog[open]')) })`));
    assert.equal(tapped.playerOpen, true, '点封面本体仍然应该打开播放器');
  });
});

test('桌面端不显示预览按钮（桌面用悬停）', { skip }, async () => {
  await withHarness(async h => {
    const desktop = VIEWPORTS.find(v => !v.mobile);
    await h.setViewport(desktop);
    const id = await h.uploadSyntheticVideo({ width: 320, height: 180, seconds: 4 });
    await h.navigate('/');
    await h.sleep(500);
    const shown = JSON.parse(await h.evaluate(`(() => {
      const b = document.querySelector('.thumbnail[data-play="${id}"] .card-preview');
      if (!b) return JSON.stringify({ found: false });
      const r = b.getBoundingClientRect();
      return JSON.stringify({ found: true, visible: r.width > 0 && r.height > 0 });
    })()`));
    if (shown.found) assert.equal(shown.visible, false, '桌面端按钮应被隐藏，避免和悬停预览重复');
  });
});

// 手机端上传入口的回归测试：点「批量上传」必须打开面板，点面板里的选择区必须触发文件选择框。
// 只使用合成库；检测的是「点击是否真的传导到 <input type=file>」，不涉及真实文件。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { withHarness, VIEWPORTS, CHROME } from './helpers/mobile-harness.mjs';

const hasChrome = existsSync(CHROME);
const skip = hasChrome ? false : '本机没有 Chrome，跳过手机端渲染测试';
const PHONES = VIEWPORTS.filter(v => v.mobile);

// 在页面里装上探针：记录 input 的 click 与 picker 相关事件有没有被触发，
// 并收集点击过程中的控制台错误与未捕获异常。
const PROBE = `(() => {
  window.__probe = { inputClicks: 0, errors: [], chosen: 0 };
  const input = document.getElementById('file-input');
  const originalClick = input.click.bind(input);
  input.click = () => { window.__probe.inputClicks++; return originalClick(); };
  input.addEventListener('click', () => { window.__probe.errors.push('input-click-event-fired'); });
  window.addEventListener('error', e => window.__probe.errors.push('window-error: ' + (e.message || '')));
  window.addEventListener('unhandledrejection', e => window.__probe.errors.push('rejection: ' + (e.reason?.message || e.reason)));
  return true;
})()`;

// 用 CDP 派发真实指针事件，尽量贴近手指点按
async function tap(h, selector) {
  const box = JSON.parse(await h.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return JSON.stringify(null);
    const r = el.getBoundingClientRect();
    return JSON.stringify({ x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: Math.round(r.width), h: Math.round(r.height) });
  })()`));
  if (!box) return { ok: false, reason: `找不到 ${selector}` };
  for (const type of ['mousePressed', 'mouseReleased']) {
    await h.send('Input.dispatchMouseEvent', {
      type, x: box.x, y: box.y, button: 'left', clickCount: 1, pointerType: 'touch'
    });
  }
  return { ok: true, box };
}

test('手机上点「批量上传」能打开面板，并触发文件选择框', { skip }, async t => {
  await withHarness(async h => {
    for (const vp of PHONES) {
      await h.setViewport(vp);
      await h.navigate('/');
      await h.evaluate(PROBE);

      // 1) 入口按钮必须可见、可点
      const entry = JSON.parse(await h.evaluate(`(() => {
        const b = document.getElementById('upload-button');
        if (!b) return JSON.stringify({ present: false });
        const r = b.getBoundingClientRect();
        const cs = getComputedStyle(b);
        return JSON.stringify({
          present: true,
          width: Math.round(r.width), height: Math.round(r.height),
          visible: r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none',
          inViewport: r.top >= 0 && r.left >= 0 && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1
        });
      })()`));
      assert.equal(entry.present, true, `${vp.name}: 找不到「批量上传」按钮`);
      assert.equal(entry.visible, true, `${vp.name}: 「批量上传」按钮不可见`);
      assert.equal(entry.inViewport, true,
        `${vp.name}: 「批量上传」按钮不在视口内（${entry.width}x${entry.height}），手机上够不到`);
      assert.ok(entry.height >= 44, `${vp.name}: 「批量上传」按钮高 ${entry.height}px，小于 44px`);

      // 2) 点击后必须打开上传面板
      const tapEntry = await tap(h, '#upload-button');
      assert.equal(tapEntry.ok, true, `${vp.name}: ${tapEntry.reason}`);
      await h.sleep(400);
      const opened = JSON.parse(await h.evaluate(`JSON.stringify({
        open: Boolean(document.getElementById('upload-dialog').open),
        probe: window.__probe
      })`));
      assert.equal(opened.open, true,
        `${vp.name}: 点「批量上传」后面板没打开。页面错误: ${JSON.stringify(opened.probe.errors)}`);

      // 3) 面板里的选择区必须能触发文件选择框
      const choose = JSON.parse(await h.evaluate(`(() => {
        const b = document.getElementById('choose-files');
        const r = b.getBoundingClientRect();
        return JSON.stringify({ width: Math.round(r.width), height: Math.round(r.height), disabled: b.disabled });
      })()`));
      assert.equal(choose.disabled, false, `${vp.name}: 「选择视频」区被禁用`);
      assert.ok(choose.height >= 44, `${vp.name}: 「选择视频」区高 ${choose.height}px，小于 44px`);

      const tapChoose = await tap(h, '#choose-files');
      assert.equal(tapChoose.ok, true, `${vp.name}: ${tapChoose.reason}`);
      await h.sleep(400);
      const after = JSON.parse(await h.evaluate('JSON.stringify(window.__probe)'));
      assert.ok(after.inputClicks >= 1,
        `${vp.name}: 点选择区后没有触发 <input type=file> 的点击（inputClicks=${after.inputClicks}）`);
    }
  });
});

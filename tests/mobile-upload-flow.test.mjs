// 手机端上传的端到端测试：真的往 <input type=file> 里注入一个文件，
// 触发真实的 change 事件，验证「选中文件 → 上传 → 服务端收到」整条链路。
// 这正是之前的测试漏掉的一环（之前只测到「点击是否传导到 input」，没测真正选文件之后）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { withHarness, VIEWPORTS, CHROME } from './helpers/mobile-harness.mjs';

const hasChrome = existsSync(CHROME);
const skip = hasChrome ? false : '本机没有 Chrome，跳过手机端渲染测试';
const PHONE = VIEWPORTS.find(v => v.name.includes('390')) || VIEWPORTS[0];

async function tap(h, selector) {
  const box = JSON.parse(await h.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return JSON.stringify(null);
    const r = el.getBoundingClientRect();
    return JSON.stringify({ x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) });
  })()`));
  if (!box) throw new Error(`找不到 ${selector}`);
  for (const type of ['mousePressed', 'mouseReleased']) {
    await h.send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1, pointerType: 'touch' });
  }
}

test('手机上真正选中文件后，上传能走完并出现在库里', { skip }, async t => {
  await withHarness(async h => {
    await h.setViewport(PHONE);
    await h.navigate('/');

    // 造一个真实的待上传文件（不是对象字面量，要经过真实的文件选择路径）
    const dir = join(h.lib.dir, 'incoming');
    mkdirSync(dir, { recursive: true });
    const uploadPath = join(dir, '手机上传验证.webm');
    writeFileSync(uploadPath, Buffer.concat([Buffer.from('GkXfo0AgQoaBAUL8BAEAAABFQk9XCAF5AQAAAABbAQAA', 'base64'), Buffer.alloc(4096, 3)]));
    assert.ok(existsSync(uploadPath));

    // 记录前端实际发出的请求，便于断言
    await h.evaluate(`(() => {
      window.__net = [];
      const of = window.fetch;
      window.fetch = (...a) => { window.__net.push('fetch ' + String(a[0])); return of.apply(window, a); };
      const oo = XMLHttpRequest.prototype.open;
      XMLHttpRequest.prototype.open = function (m, u) { window.__net.push('xhr ' + m + ' ' + u); return oo.apply(this, arguments); };
      return true;
    })()`);

    // 1) 打开上传面板
    await tap(h, '#upload-button');
    await h.sleep(400);
    assert.equal(JSON.parse(await h.evaluate(`JSON.stringify(Boolean(document.getElementById('upload-dialog').open))`)), true, '面板应已打开');

    // 2) 点「选择视频」区，触发文件选择
    await tap(h, '#choose-files');
    await h.sleep(300);

    // 3) 用 CDP 把真实文件塞进 input —— 这一步会触发真实的 change 事件
    const doc = await h.send('DOM.getDocument', { depth: 1 });
    const found = await h.send('DOM.querySelector', { nodeId: doc.result.root.nodeId, selector: '#file-input' });
    assert.ok(found.result?.nodeId, '应能定位到 #file-input');
    await h.send('DOM.setFileInputFiles', { files: [uploadPath], nodeId: found.result.nodeId });
    await h.sleep(1500);

    // 4) 上传应已发生：前端发出过 POST 与 PUT
    const net = JSON.parse(await h.evaluate(`JSON.stringify(window.__net)`));
    const posted = net.some(x => x.includes('/api/videos'));
    const uploaded = net.some(x => x.includes('xhr PUT') && x.includes('/file'));
    assert.ok(posted, `点选文件后应创建上传记录，实际请求：${JSON.stringify(net)}`);
    assert.ok(uploaded, `点选文件后应发起文件传输，实际请求：${JSON.stringify(net)}`);

    // 5) 面板里应出现该文件且不再是「等待上传」
    const row = await h.evaluate(`(() => {
      const el = document.getElementById('upload-list');
      return el ? el.textContent : '';
    })()`);
    assert.match(row, /手机上传验证\.webm/, `面板里应出现选中的文件，实际内容："${row}"`);

    // 6) 等上传完成，确认状态不是失败
    let finalText = '';
    for (let i = 0; i < 25; i++) {
      finalText = await h.evaluate(`document.getElementById('upload-list').textContent`);
      if (/已保存|失败|重复/.test(finalText)) break;
      await h.sleep(800);
    }
    assert.doesNotMatch(finalText, /失败/, `上传不应失败，实际显示："${finalText}"`);
    assert.match(finalText, /已保存|重复/, `上传应完成，实际显示："${finalText}"`);
  });
});

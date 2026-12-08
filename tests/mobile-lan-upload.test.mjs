// 局域网模式的端到端测试：真实浏览器 + 密码登录 + 真正选中文件上传。
// 这是之前唯一没测过的组合——手机就是这样访问的（密码会话 + LAN Host/Origin）。
// 使用隔离的临时库，不接触用户的 data，也不碰正在运行的服务。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { createApp } from '../src/server.mjs';
import { createSyntheticLibrary } from './helpers/synthetic-library.mjs';

const CHROME = process.env.CHROME_PATH || (process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe') : 'chrome');
const skip = existsSync(CHROME) ? false : '本机没有 Chrome，跳过浏览器测试';
const PASSWORD = 'lan-test-pass-1';
const PORT = 48421;

function lanAddress() {
  for (const list of Object.values(networkInterfaces())) {
    for (const item of list || []) {
      if (item.family === 'IPv4' && !item.internal && !item.address.startsWith('169.254.')) return item.address;
    }
  }
  return null;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

test('局域网 + 密码登录后，手机上选文件能真正上传成功', { skip }, async () => {
  const lan = lanAddress();
  if (!lan) return; // 没有可用网卡就跳过

  const lib = createSyntheticLibrary();
  const app = createApp({ dataDir: lib.dir, port: PORT, host: '0.0.0.0', lan: true, lanPassword: PASSWORD });
  await app.start();

  const profile = mkdtempSync(join(tmpdir(), 'yingku-lan-chrome-'));
  const debugPort = PORT + 1;
  const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--hide-scrollbars', `--user-data-dir=${profile}`, `--remote-debugging-port=${debugPort}`, 'about:blank'], { stdio: 'ignore' });

  let ws;
  try {
    let list;
    for (let i = 0; i < 60; i++) {
      await sleep(250);
      try { const r = await fetch(`http://127.0.0.1:${debugPort}/json/list`); if (r.ok) { list = await r.json(); break; } } catch {}
    }
    if (!list) throw new Error('无法连接无头 Chrome');
    ws = new WebSocket(list.find(t => t.type === 'page').webSocketDebuggerUrl);
    await new Promise(r => ws.addEventListener('open', r));

    let id = 0; const pending = new Map();
    ws.addEventListener('message', ev => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    });
    const send = (method, params = {}) => new Promise(r => { const n = ++id; pending.set(n, r); ws.send(JSON.stringify({ id: n, method, params })); });
    const evaluate = async expr => (await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })).result?.result?.value;

    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
    await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });

    const base = `http://${lan}:${PORT}`;

    // --- 1. 未登录访问局域网地址：应给登录页 ---
    await send('Page.navigate', { url: base + '/' });
    await sleep(2000);
    const loginMarkup = await evaluate('document.body.textContent.slice(0, 120)');
    assert.match(String(loginMarkup), /访问密码/, `局域网首次访问应给登录页，实际："${loginMarkup}"`);

    // --- 2. 提交密码登录 ---
    await evaluate(`(() => {
      document.getElementById('password').value = ${JSON.stringify(PASSWORD)};
      document.querySelector('form').submit();
      return true;
    })()`);
    await sleep(2500);

    const afterLogin = await evaluate(`JSON.stringify({
      hasApp: Boolean(document.getElementById('video-grid')),
      hasUploadButton: Boolean(document.getElementById('upload-button')),
      hasFileInput: Boolean(document.getElementById('file-input'))
    })`);
    const state = JSON.parse(afterLogin);
    assert.equal(state.hasApp, true, `登录后应拿到应用页面，实际：${afterLogin}`);
    assert.equal(state.hasFileInput, true, '应用页面应有文件输入框');

    // --- 3. 造一个真实文件，走完整的点选→上传路径 ---
    const dir = join(lib.dir, 'incoming');
    mkdirSync(dir, { recursive: true });
    const uploadPath = join(dir, '局域网手机上传.webm');
    writeFileSync(uploadPath, Buffer.concat([Buffer.from('GkXfo0AgQoaBAUL8BAEAAABFQk9XCAF4AQAAAABbAQAA', 'base64'), Buffer.alloc(8192, 5)]));

    await evaluate(`(() => {
      window.__net = [];
      window.__errors = [];
      const of = window.fetch;
      window.fetch = (...a) => { window.__net.push('fetch ' + String(a[0])); return of.apply(window, a); };
      const oo = XMLHttpRequest.prototype.open;
      XMLHttpRequest.prototype.open = function (m, u) { window.__net.push('xhr ' + m + ' ' + u); return oo.apply(this, arguments); };
      window.addEventListener('error', e => window.__errors.push(String(e.message)));
      return true;
    })()`);

    await evaluate(`document.getElementById('upload-button').click()`);
    await sleep(500);
    assert.equal(await evaluate(`Boolean(document.getElementById('upload-dialog').open)`), true, '上传面板应打开');

    const doc = await send('DOM.getDocument', { depth: 1 });
    const found = await send('DOM.querySelector', { nodeId: doc.result.root.nodeId, selector: '#file-input' });
    await send('DOM.setFileInputFiles', { files: [uploadPath], nodeId: found.result.nodeId });
    await sleep(2500);

    // --- 4. 断言：请求已发出（这是手机失败时最需要看到的信息）---
    const net = JSON.parse(await evaluate('JSON.stringify(window.__net)'));
    const errors = JSON.parse(await evaluate('JSON.stringify(window.__errors)'));
    assert.ok(net.some(x => x.includes('/api/videos')), `应创建上传记录，实际请求：${JSON.stringify(net)}，页面错误：${JSON.stringify(errors)}`);
    assert.ok(net.some(x => x.includes('xhr PUT') && x.includes('/file')), `应发起文件传输，实际请求：${JSON.stringify(net)}`);

    // --- 5. 等结束，确认不是失败 ---
    let text = '';
    for (let i = 0; i < 30; i++) {
      text = String(await evaluate(`document.getElementById('upload-list').textContent`));
      if (/已保存|失败|重复/.test(text)) break;
      await sleep(800);
    }
    assert.doesNotMatch(text, /失败/, `局域网下上传不应失败，面板显示："${text}"，页面错误：${JSON.stringify(errors)}`);
    assert.match(text, /已保存|重复/, `上传应完成，面板显示："${text}"`);
  } finally {
    try { ws?.close(); } catch {}
    chrome.kill();
    await sleep(400);
    try { rmSync(profile, { recursive: true, force: true }); } catch {}
    try { await app.close(); } catch {}
    lib.cleanup();
  }
});

test('局域网下大文件中断后能自动续传并保持内容正确', { skip }, async t => {
  const lan = lanAddress();
  if (!lan) return;

  const lib = createSyntheticLibrary();
  const app = createApp({ dataDir: lib.dir, port: PORT + 2, host: '0.0.0.0', lan: true, lanPassword: PASSWORD });
  await app.start();
  const base = `http://${lan}:${PORT + 2}`;
  t.after(async () => { await app.close(); lib.cleanup(); });

  // 用一个有明显内容模式的大载荷，最后逐字节校验
  const size = 8 * 1024 * 1024;
  const payload = Buffer.alloc(size);
  for (let i = 0; i < size; i++) payload[i] = (i * 7) % 251;

  const login = await fetch(`${base}/login`, {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'password=' + encodeURIComponent(PASSWORD)
  });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const { token } = await (await fetch(`${base}/api/session`, { headers: { cookie } })).json();
  const created = await (await fetch(`${base}/api/videos`, {
    method: 'POST',
    headers: { cookie, 'x-library-token': token, origin: base, 'content-type': 'application/json' },
    body: JSON.stringify({ originalName: 'resume-lan.webm', expectedSize: size })
  })).json();

  // 传一半就强行断开，模拟手机在 Wi-Fi 上掉线
  await new Promise(resolve => {
    const req = request(`${base}/api/videos/${created.id}/file`, {
      method: 'PUT',
      headers: {
        cookie, origin: base, 'x-library-token': token,
        'content-type': 'application/octet-stream', 'content-length': size
      }
    });
    req.on('error', () => {});
    req.on('close', resolve);
    req.write(payload.subarray(0, Math.floor(size / 2)));
    setTimeout(() => req.destroy(), 80);
  });

  const state = await (await fetch(`${base}/api/videos/${created.id}`, { headers: { cookie } })).json();
  assert.ok(state.receivedBytes > 0, `服务端应保留已收字节，实际 ${state.receivedBytes}`);
  const offset = state.receivedBytes;

  // 从断点续传剩余部分。
  // 刚断开时上传锁可能还没释放（返回 409），真实客户端会稍后重试，这里同样处理。
  let resume = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    resume = await fetch(`${base}/api/videos/${created.id}/file`, {
      method: 'PUT',
      headers: {
        cookie, origin: base, 'x-library-token': token,
        'content-type': 'application/octet-stream', 'x-upload-offset': String(offset)
      },
      body: payload.subarray(offset)
    });
    if (resume.status !== 409) break;
    await new Promise(r => setTimeout(r, 200));
  }
  assert.equal(resume.status, 200, `续传应成功，实际 ${resume.status} ${await resume.text()}`);

  // 内容必须完全一致
  const downloaded = Buffer.from(await (await fetch(`${base}/media/${created.id}`, { headers: { cookie } })).arrayBuffer());
  assert.equal(downloaded.length, size, '最终大小必须等于源文件');
  assert.ok(downloaded.equals(payload), '续传后内容必须与源文件逐字节一致');
});

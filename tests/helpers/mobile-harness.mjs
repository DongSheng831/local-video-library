// 手机端检查装置：起一个隔离的合成库服务，用无头 Chrome 在手机视口下量布局并截图。
// 全程只使用合成数据（色块封面 + 假标题），不连用户的服务、不读用户的 data。
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSyntheticLibrary } from './synthetic-library.mjs';
import { createApp } from '../../src/server.mjs';

const CHROME = process.env.CHROME_PATH || (process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe') : 'chrome');
const PORT = 47950;
const sleep = ms => new Promise(r => setTimeout(r, ms));

// 真实手机视口（含刘海屏与横屏）
export const VIEWPORTS = [
  { name: 'iphone-se-375', width: 375, height: 667, dpr: 2, mobile: true },
  { name: 'iphone-14-390', width: 390, height: 844, dpr: 3, mobile: true, safeArea: { top: 47, bottom: 34 } },
  { name: 'android-412', width: 412, height: 915, dpr: 2.6, mobile: true },
  { name: 'landscape-844', width: 844, height: 390, dpr: 3, mobile: true, safeArea: { left: 47, right: 47, bottom: 21 } },
  { name: 'desktop-1440', width: 1440, height: 900, dpr: 1, mobile: false }
];

export async function withHarness(fn) {
  const lib = createSyntheticLibrary();
  const app = createApp({ dataDir: lib.dir, port: PORT, host: '127.0.0.1' });
  await app.start();

  const profile = mkdtempSync(join(tmpdir(), 'yingku-chrome-'));
  const debugPort = PORT + 1;
  const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--hide-scrollbars', '--force-device-scale-factor=1',
    // 真机上静音视频是允许自动播放的；无头 Chrome 默认更严格，这里放开以贴近手机
    '--autoplay-policy=no-user-gesture-required',
    // 让 performance.memory 返回可信数值，便于量内存
    '--enable-precise-memory-info',
    `--user-data-dir=${profile}`, `--remote-debugging-port=${debugPort}`, 'about:blank'], { stdio: 'ignore' });

  let ws;
  try {
    let list;
    for (let i = 0; i < 60; i++) {
      await sleep(250);
      try { const r = await fetch(`http://127.0.0.1:${debugPort}/json/list`); if (r.ok) { list = await r.json(); break; } } catch {}
    }
    if (!list) throw new Error('无法连接无头 Chrome 的调试端口');
    ws = new WebSocket(list.find(t => t.type === 'page').webSocketDebuggerUrl);
    await new Promise(r => ws.addEventListener('open', r));

    let id = 0; const pending = new Map();
    const consoleErrors = [];
    ws.addEventListener('message', ev => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
      if (m.method === 'Runtime.exceptionThrown') consoleErrors.push((m.params.exceptionDetails?.exception?.description || '').split('\n')[0]);
    });
    const send = (method, params = {}) => new Promise(r => { const n = ++id; pending.set(n, r); ws.send(JSON.stringify({ id: n, method, params })); });
    const evaluate = async expr => (await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })).result?.result?.value;

    const setViewport = async vp => {
      await send('Emulation.setDeviceMetricsOverride', {
        width: vp.width, height: vp.height, deviceScaleFactor: vp.dpr || 1, mobile: Boolean(vp.mobile)
      });
      await send('Emulation.setTouchEmulationEnabled', { enabled: Boolean(vp.mobile), maxTouchPoints: 5 });
      // 模拟刘海/底部横条
      const sa = vp.safeArea;
      await send('Emulation.setSafeAreaInsets', sa
        ? { insets: { top: sa.top || 0, left: sa.left || 0, bottom: sa.bottom || 0, right: sa.right || 0 } }
        : { insets: { top: 0, left: 0, bottom: 0, right: 0 } });
    };

    const origin = app.origin;
    const navigate = async (path, wait = 2200) => {
      await send('Page.navigate', { url: origin + path });
      await sleep(wait);
    };
    // 在「当前页面」生成一段已验证可解码的视频并返回 blob URL。
    // 注意 blob URL 与创建它的页面绑定，调用后不要再 navigate。
    const makeBlobUrlInPage = async ({ width = 320, height = 568, seconds = 3 } = {}) => {
      const url = await evaluate(`(async () => {
        const c = document.createElement('canvas');
        c.width = ${width}; c.height = ${height};
        const g = c.getContext('2d');
        const mime = ['video/webm;codecs=vp8', 'video/webm'].find(t => MediaRecorder.isTypeSupported(t));
        const rec = new MediaRecorder(c.captureStream(15), { mimeType: mime });
        const chunks = [];
        rec.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
        const done = new Promise(r => { rec.onstop = r; });
        rec.start();
        const frames = ${seconds} * 15;
        for (let i = 0; i < frames; i++) {
          g.fillStyle = 'hsl(' + (i * 6) + ' 60% 40%)';
          g.fillRect(0, 0, ${width}, ${height});
          g.fillStyle = '#fff';
          g.font = 'bold ' + Math.round(${height} / 8) + 'px sans-serif';
          g.textAlign = 'center';
          g.fillText('F' + i, ${width} / 2, ${height} / 2);
          await new Promise(r => setTimeout(r, 1000 / 15));
        }
        rec.stop();
        await done;
        const blob = new Blob(chunks, { type: 'video/webm' });
        const url = URL.createObjectURL(blob);
        const probe = document.createElement('video');
        probe.muted = true;
        const ok = await new Promise(resolve => {
          const t = setTimeout(() => resolve(false), 4000);
          probe.onloadeddata = () => { clearTimeout(t); resolve(probe.videoWidth > 0); };
          probe.onerror = () => { clearTimeout(t); resolve(false); };
          probe.src = url;
        });
        if (!ok) return 'ERR 生成的合成视频无法解码';
        return url;
      })()`);
      if (typeof url === 'string' && url.startsWith('ERR')) throw new Error(url);
      return url;
    };

    // 在浏览器里现场生成一段可解码的视频，并返回可直接播放的 blob URL。
    // 不用服务端的 /media：无头 Chrome 对 MediaRecorder 产出的 webm 有时无法
    // 二次解复用（DEMUXER_ERROR），那是测试环境限制，跟应用无关。
    const makePlayableBlobUrl = async ({ width = 320, height = 568, seconds = 3 } = {}) => {
      await navigate('/');
      const url = await evaluate(`(async () => {
        const c = document.createElement('canvas');
        c.width = ${width}; c.height = ${height};
        const g = c.getContext('2d');
        const mime = ['video/webm;codecs=vp8', 'video/webm'].find(t => MediaRecorder.isTypeSupported(t));
        const rec = new MediaRecorder(c.captureStream(15), { mimeType: mime });
        const chunks = [];
        rec.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
        const done = new Promise(r => { rec.onstop = r; });
        rec.start();
        const frames = ${seconds} * 15;
        for (let i = 0; i < frames; i++) {
          g.fillStyle = 'hsl(' + (i * 6) + ' 60% 40%)';
          g.fillRect(0, 0, ${width}, ${height});
          g.fillStyle = '#fff';
          g.font = 'bold ' + Math.round(${height} / 8) + 'px sans-serif';
          g.textAlign = 'center';
          g.fillText('F' + i, ${width} / 2, ${height} / 2);
          await new Promise(r => setTimeout(r, 1000 / 15));
        }
        rec.stop();
        await done;
        const blob = new Blob(chunks, { type: 'video/webm' });
        const url = URL.createObjectURL(blob);
        // 先确认这段视频真的能播，避免用坏媒体验证出假结论
        const probe = document.createElement('video');
        probe.muted = true;
        const ok = await new Promise(resolve => {
          const t = setTimeout(() => resolve(false), 4000);
          probe.onloadeddata = () => { clearTimeout(t); resolve(probe.videoWidth > 0); };
          probe.onerror = () => { clearTimeout(t); resolve(false); };
          probe.src = url;
        });
        if (!ok) return 'ERR 生成的合成视频无法解码';
        return url;
      })()`);
      if (typeof url === 'string' && url.startsWith('ERR')) throw new Error(url);
      return url;
    };

    // 用真实上传接口灌入一段合成视频（用于验证上传链路本身）
    const uploadSyntheticVideo = async ({ width = 320, height = 180, seconds = 4 } = {}) => {
      await navigate('/');
      // 注意：这里必须用 await 取值，不能写 .then()——
      // 否则 evaluate 会把未解析的 Promise 交出去，结果恒为 undefined。
      const idFromPage = await evaluate(`(async () => {
        const make = async () => {
          const c = document.createElement('canvas');
          c.width = ${width}; c.height = ${height};
          const g = c.getContext('2d');
          const mime = ['video/webm;codecs=vp8', 'video/webm'].find(t => MediaRecorder.isTypeSupported(t));
          const rec = new MediaRecorder(c.captureStream(15), { mimeType: mime });
          const chunks = [];
          rec.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
          const done = new Promise(r => { rec.onstop = r; });
          rec.start();
          const frames = ${seconds} * 15;
          for (let i = 0; i < frames; i++) {
            g.fillStyle = 'hsl(' + (i * 4) + ' 60% 40%)';
            g.fillRect(0, 0, ${width}, ${height});
            g.fillStyle = '#fff';
            g.font = 'bold ' + Math.round(${height} / 6) + 'px sans-serif';
            g.textAlign = 'center';
            g.fillText('F' + i, ${width} / 2, ${height} / 2);
            await new Promise(r => setTimeout(r, 1000 / 15));
          }
          rec.stop();
          await done;
          return new Blob(chunks, { type: 'video/webm' });
        };
        const blob = await make();
        const token = (await (await fetch('/api/session')).json()).token;
        const createRes = await fetch('/api/videos', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-library-token': token },
          body: JSON.stringify({ originalName: 'synthetic-mobile-check.webm', title: '合成的手机验证视频', expectedSize: blob.size, tags: ['合成'] })
        });
        if (!createRes.ok) return 'ERR 创建失败 ' + createRes.status + ' ' + (await createRes.text());
        const created = await createRes.json();
        const putRes = await fetch('/api/videos/' + created.id + '/file', {
          method: 'PUT',
          headers: { 'content-type': 'application/octet-stream', 'x-library-token': token },
          body: blob
        });
        if (!putRes.ok) return 'ERR 上传失败 ' + putRes.status + ' ' + (await putRes.text());
        return created.id;
      })()`);
      if (typeof idFromPage === 'string' && idFromPage.startsWith('ERR')) throw new Error(idFromPage);
      if (typeof idFromPage !== 'string' || !idFromPage) throw new Error('上传没有返回视频 id: ' + JSON.stringify(idFromPage));
      return idFromPage;
    };
    const screenshot = async file => {
      const shot = await send('Page.captureScreenshot', { format: 'png' });
      writeFileSync(file, Buffer.from(shot.result.data, 'base64'));
      return file;
    };

    return await fn({ lib, app, base: app.origin, send, evaluate, setViewport, navigate, screenshot, uploadSyntheticVideo, makeBlobUrlInPage, sleep, consoleErrors });
  } finally {
    // 顺序很重要：先关浏览器与连接，再关服务与临时目录，
    // 否则 Node 可能因为残留句柄不退出，端口被占（EADDRINUSE）留给下一次。
    try { ws?.close(); } catch {}
    try { chrome.kill(); } catch {}
    await sleep(400);
    try { rmSync(profile, { recursive: true, force: true }); } catch {}
    try { await app.close(); } catch {}
    lib.cleanup();
    await sleep(150);
  }
}

// 在手机视口下量一个页面：横向溢出、触控目标、hover 依赖、安全区
export const AUDIT_SCRIPT = `(() => {
  const vw = innerWidth, vh = innerHeight;
  const de = document.documentElement;
  const name = e => e.tagName.toLowerCase()
    + (e.id ? '#' + e.id : '')
    + (typeof e.className === 'string' && e.className ? '.' + e.className.trim().split(/\\s+/)[0] : '');
  const visible = e => { const r = e.getBoundingClientRect(); const cs = getComputedStyle(e); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none'; };

  // 横向溢出
  const overflowing = [...document.querySelectorAll('body *')]
    .filter(e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.right > vw + 1; })
    .map(e => name(e) + ' @' + Math.round(e.getBoundingClientRect().right))
    .filter((x, i, a) => a.indexOf(x) === i)
    .slice(0, 10);

  // 触控目标：高度不足 44px 都算；宽度只对非文字按钮要求（标题按钮的宽度由文字决定）
  const clickable = [...document.querySelectorAll('button, a, [role=button], input, select, summary, .thumbnail, .nav-item')].filter(visible);
  const tooSmall = clickable
    .filter(e => {
      const r = e.getBoundingClientRect();
      if (r.height < 44) return true;
      const isTextButton = e.classList.contains('card-title') || e.tagName === 'A';
      return !isTextButton && r.width < 24;
    })
    .map(e => { const r = e.getBoundingClientRect(); return name(e) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height); })
    .filter((x, i, a) => a.indexOf(x) === i);

  // 仍依赖 hover 才可见的元素
  const hoverOnly = [...document.querySelectorAll('.card-play')].filter(e => {
    const cs = getComputedStyle(e);
    return cs.display !== 'none' && parseFloat(cs.opacity) === 0;
  }).length;

  // 输入框键盘类型
  const inputs = [...document.querySelectorAll('input, textarea, select')].filter(visible).map(e => ({
    id: e.id || e.name || e.type,
    type: e.type,
    inputmode: e.inputMode || '',
    fontSize: getComputedStyle(e).fontSize,
    height: Math.round(e.getBoundingClientRect().height)
  }));

  return JSON.stringify({
    viewport: vw + 'x' + vh,
    docScrollWidth: de.scrollWidth,
    horizontalOverflow: de.scrollWidth > vw + 1,
    overflowing,
    clickableCount: clickable.length,
    tooSmallCount: tooSmall.length,
    tooSmall: tooSmall.slice(0, 14),
    hoverOnlyPlayButtons: hoverOnly,
    inputs,
    safeAreaApplied: getComputedStyle(document.body).paddingLeft
  });
})()`;

export { CHROME, PORT };

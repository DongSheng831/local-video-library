// 上传失败时必须给出可诊断的原因：HTTP 状态码 + 服务端说明 + 文件名，
// 并且要在顶部提示一次（手机上面板可滚动，失败行常常在首屏之外看不到）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

function fixture() {
  const elements = new Map();
  const toasts = [];
  const xhrs = [];
  const el = id => {
    if (!elements.has(id)) {
      elements.set(id, {
        value: '', textContent: '', innerHTML: '', hidden: false, open: false, disabled: false,
        style: {}, classList: { add() {}, remove() {}, toggle() {} },
        querySelector() { return el(id + '-child'); },
        showModal() { this.open = true; }, close() { this.open = false; }, click() { this.onclick?.(); },
        addEventListener() {}, append() {}
      });
    }
    return elements.get(id);
  };

  class XHR {
    upload = {};
    status = 0; responseText = '';
    headers = {};
    open(method, path) { this.method = method; this.path = path; }
    setRequestHeader(name, value) { this.headers[name] = value; }
    send(file) { this.file = file; xhrs.push(this); }
    finish(status, body) { this.status = status; this.responseText = body; this.onload(); }
    fail() { this.onerror(); }
  }

  const document = {
    getElementById: el,
    addEventListener() {},
    createElement() { return { style: {}, addEventListener() {}, removeEventListener() {}, removeAttribute() {}, load() {}, play() {} }; }
  };

  const source = readFileSync(new URL('../public/upload.js', import.meta.url), 'utf8')
    .replace(/^import .*;\s*$/gm, '')
    .replace(/export (async )?function /g, (_, a) => `${a || ''}function `);
  const calls = [];
  // 服务端已经收到多少字节：由测试通过 receivedBytesFor 指定
  const receivedBytesFor = { value: 0 };
  const sandbox = {
    document,
    window: { addEventListener() {} },
    XMLHttpRequest: XHR,
    Blob: class {
      constructor(parts) {
        this.size = (parts || []).reduce((n, p) => {
          if (!p) return n;
          if (typeof p.byteLength === 'number') return n + p.byteLength;   // ArrayBuffer / TypedArray
          if (typeof p.size === 'number') return n + p.size;               // Blob / File
          return n;
        }, 0);
      }
    },
    crypto: {},
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    setTimeout, clearTimeout, clearInterval, queueMicrotask,
    bytes: n => `${n} B`,
    escapeHtml: String,
    icon: () => '',
    toast: (message, error) => toasts.push({ message, error }),
    authHeaders: () => ({ 'x-library-token': 'tok' }),
    extractPreview: async () => ({ duration: 1, cover: new Blob([]), width: 2, height: 2 }),
    // 第一步（POST 元数据）成功；GET 单个视频返回服务端已收字节
    api: async (path, method) => {
      calls.push({ path, method });
      if (method === 'POST') return { id: 'v1' };
      if (method === undefined || method === 'GET') return { id: 'v1', state: 'uploading', receivedBytes: receivedBytesFor.value };
      return {};
    }
  };
  runInNewContext(source + '\nthis.factory=setupUploads;', sandbox);
  const uploads = sandbox.factory({ currentGroup: () => '', refresh: async () => {}, retryDelayMs: 30 });
  const tick = () => new Promise(resolve => setImmediate(resolve));
  return { uploads, el, toasts, xhrs, tick, calls, receivedBytesFor };
}

test('上传被服务端拒绝时，错误信息包含状态码与服务端说明', async () => {
  const f = fixture();
  f.uploads.addFiles([{ name: '手机视频.mp4', size: 1024 }]);
  await f.tick(); await f.tick();
  assert.equal(f.xhrs.length, 1, '应该已经发起二进制上传');

  f.xhrs[0].finish(401, JSON.stringify({ error: '服务已重启，请刷新页面' }));
  await f.tick(); await f.tick();

  const row = f.el('upload-list').innerHTML;
  assert.match(row, /HTTP 401/, '行内应出现 HTTP 状态码');
  assert.match(row, /服务已重启/, '行内应出现服务端的说明');
  assert.match(row, /手机视频\.mp4/, '行内应带上文件名');
});

test('上传被拒绝时同时在顶部提示，避免手机上滚动不到', async () => {
  const f = fixture();
  f.uploads.addFiles([{ name: '手机视频.mp4', size: 1024 }]);
  await f.tick(); await f.tick();
  f.xhrs[0].finish(403, JSON.stringify({ error: '写入请求未通过来源校验' }));
  await f.tick(); await f.tick();

  assert.equal(f.toasts.length, 1, '应当只提示一次');
  assert.equal(f.toasts[0].error, true, '应当是错误提示');
  assert.match(f.toasts[0].message, /HTTP 403/);
  assert.match(f.toasts[0].message, /来源校验/);
});

test('网络中断与超时给出各自可操作的建议', async () => {
  const f = fixture();
  f.uploads.addFiles([{ name: 'a.mp4', size: 1024 }]);
  await f.tick(); await f.tick();
  // 一直断到重试次数用尽，最终错误必须给出可操作建议
  for (let i = 0; i < 4 && i < f.xhrs.length + 3; i++) {
    const xhr = f.xhrs[i];
    if (!xhr) { await new Promise(r => setTimeout(r, 60)); await f.tick(); continue; }
    xhr.fail();
    await new Promise(r => setTimeout(r, 60));
    await f.tick(); await f.tick();
  }
  assert.ok(f.toasts.length >= 1, '应给出失败提示');
  assert.match(f.toasts[f.toasts.length - 1].message, /同一个 Wi-Fi/, '网络中断要提示检查 Wi-Fi');
  assert.match(f.toasts[f.toasts.length - 1].message, /a\.mp4/, '也要带上文件名');
});

test('连接中断后自动从断点续传，只补传剩余部分', async () => {
  const f = fixture();
  const file = { name: '大文件.mp4', size: 1000, slice: from => ({ sliced: from, size: 1000 - from }) };
  f.uploads.addFiles([file]);
  await f.tick(); await f.tick();
  assert.equal(f.xhrs.length, 1, '首次上传');

  // 第一次传了 400 字节后连接中断，服务端报出已收 400
  f.receivedBytesFor.value = 400;
  f.xhrs[0].finish(500, JSON.stringify({ error: '操作未完成，请稍后重试', receivedBytes: 400 }));
  await new Promise(r => setTimeout(r, 80));
  await f.tick(); await f.tick();
  assert.ok(f.calls.some(c => c.path.startsWith('/api/videos/')), '应当查询过服务端已收字节');
  assert.ok(/续传/.test(f.el('upload-list').innerHTML), '应提示正在续传');

  assert.equal(f.xhrs.length, 2, '应当发起第二次上传');
  assert.equal(f.xhrs[1].headers['X-Upload-Offset'], '400', '第二次必须声明从第 400 字节继续');
  assert.deepEqual(f.xhrs[1].file, { sliced: 400, size: 600 }, '只应发送剩余部分，不能重传前 400 字节');

  // 第二次成功
  f.xhrs[1].finish(200, JSON.stringify({ id: 'v1', state: 'ready' }));
  await f.tick(); await f.tick(); await f.tick();
  assert.equal(f.toasts.filter(t => t.error).length, 0, '续传成功后不应再报错');
});

test('服务端明确拒绝时不重试，避免无意义的重复传输', async () => {
  const f = fixture();
  f.uploads.addFiles([{ name: 'b.mp4', size: 1000 }]);
  await f.tick(); await f.tick();
  f.xhrs[0].finish(400, JSON.stringify({ error: '上传大小与所选文件不一致' }));
  await new Promise(r => setTimeout(r, 120));
  await f.tick(); await f.tick();
  assert.equal(f.xhrs.length, 1, '被明确拒绝时不应自动重试');
  assert.match(f.toasts[0].message, /HTTP 400/, '应把拒绝原因显示出来');
});

test('浏览器不支持 File.slice 时，断线后退化为整份重传而不是报错', async () => {
  const f = fixture();
  // 老浏览器（部分 Safari / WebView / 安卓内核）的 File 没有 slice()
  const file = { name: '老内核.mp4', size: 1000 };
  f.uploads.addFiles([file]);
  await f.tick(); await f.tick();
  assert.equal(f.xhrs.length, 1);

  f.xhrs[0].fail();                       // 连接中断
  await new Promise(r => setTimeout(r, 80));
  await f.tick(); await f.tick();

  assert.equal(f.xhrs.length, 2, '没有 slice 也要重试，不能直接失败');
  assert.ok(!('X-Upload-Offset' in f.xhrs[1].headers),
    '没有 slice 时绝不能声明 offset，否则服务端从中间写会导致文件错位');
  assert.equal(f.xhrs[1].file, file, '应整份重传');

  f.xhrs[1].finish(200, JSON.stringify({ id: 'v1', state: 'ready' }));
  await f.tick(); await f.tick(); await f.tick();
  assert.equal(f.toasts.filter(t => t.error).length, 0, '降级重传成功后不应报错');
});

test('0 字节文件直接拒绝：不发请求、不留记录、提示损坏', async () => {
  const f = fixture();
  // 模拟安卓内容提供器给出的、读不出内容的 File（size=0，arrayBuffer 返回空）
  const broken = {
    name: '5_6109154270580310123(1).mp4', size: 0,
    arrayBuffer: async () => new ArrayBuffer(0)
  };
  f.uploads.addFiles([broken]);
  await f.tick(); await f.tick(); await f.tick();

  assert.equal(f.xhrs.length, 0, '0 字节不应发起任何上传请求');
  assert.ok(!f.calls.some(c => c.path === '/api/videos'), '不应创建上传记录（否则库里会留下空记录）');
  assert.equal(f.toasts.length, 1, '应当提示用户');
  assert.equal(f.toasts[0].error, true);
  assert.match(f.toasts[0].message, /损坏|无法上传/, `提示应说明文件有问题，实际："${f.toasts[0].message}"`);
  assert.ok(/0 字节/.test(f.toasts[0].message), '提示里应点明 0 字节');
});

test('报 0 字节但其实读得出内容的文件，提示改为「先保存到本地」', async () => {
  const f = fixture();
  // 浏览器没拿到大小，但真读能读出内容
  const odd = {
    name: '网盘项目.mp4', size: 0,
    arrayBuffer: async () => new ArrayBuffer(1024)
  };
  f.uploads.addFiles([odd]);
  await f.tick(); await f.tick(); await f.tick();

  assert.equal(f.xhrs.length, 0, '仍不应按 0 字节去发请求');
  assert.ok(!f.calls.some(c => c.path === '/api/videos'), '不应创建上传记录');
  assert.match(f.toasts[0].message, /保存到手机本地/, `应给出可操作建议，实际："${f.toasts[0].message}"`);
});

test('正常文件不受影响，仍会创建记录并上传', async () => {
  const f = fixture();
  f.uploads.addFiles([{ name: '正常.mp4', size: 1024 }]);
  await f.tick(); await f.tick();
  assert.ok(f.calls.some(c => c.path === '/api/videos' && c.method === 'POST'), '正常文件应创建上传记录');
  assert.equal(f.xhrs.length, 1, '正常文件应发起上传');
});

test('刚断线时的 409「正在上传」应当重试，而不是直接放弃', async () => {
  const f = fixture();
  f.uploads.addFiles([{ name: '掉线.mp4', size: 1000 }]);
  await f.tick(); await f.tick();
  // 第一次连接中断
  f.xhrs[0].fail();
  await new Promise(r => setTimeout(r, 60));
  await f.tick(); await f.tick();
  assert.equal(f.xhrs.length, 2, '应发起续传');

  // 续传时服务端还没释放上传锁 → 409；这必须被当作可重试，否则手机上每次掉线都会彻底失败
  f.receivedBytesFor.value = 300;
  f.xhrs[1].finish(409, JSON.stringify({ error: '此视频正在上传，请勿重复提交' }));
  await new Promise(r => setTimeout(r, 80));
  await f.tick(); await f.tick();
  assert.equal(f.xhrs.length, 3, '409 之后应当再试一次，不能直接失败');
  assert.ok(!f.toasts.some(t => /409/.test(t.message)), '不应把 409 当最终错误报给用户');

  // 这次锁已释放，上传成功
  f.xhrs[2].finish(200, JSON.stringify({ id: 'v1', state: 'ready' }));
  await f.tick(); await f.tick(); await f.tick();
  assert.equal(f.toasts.filter(t => t.error).length, 0, '最终成功后不应有错误提示');
});

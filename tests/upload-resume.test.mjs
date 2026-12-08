// 断点续传的端到端测试：真的把一次上传打断，然后断言
//   1) 服务端保留了已收到的前缀并告知偏移量
//   2) 客户端从该偏移继续，只补传剩下的部分
//   3) 最终文件内容与源文件逐字节一致
// 使用隔离的临时库。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { createApp } from '../src/server.mjs';

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'video-resume-'));
  const app = createApp({ dataDir: dir, port: 0 });
  await app.start();
  const cookie = (await fetch(app.origin)).headers.get('set-cookie').split(';')[0];
  const token = (await (await fetch(`${app.origin}/api/session`, { headers: { cookie } })).json()).token;
  t.after(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }); });
  const call = (path, method = 'GET', body, extra = {}) => {
    const headers = { cookie, ...(method === 'GET' ? {} : { origin: app.origin, 'x-library-token': token }), ...extra };
    if (body && typeof body === 'object' && !(body instanceof Uint8Array)) { body = JSON.stringify(body); headers['content-type'] = 'application/json'; }
    return fetch(`${app.origin}${path}`, { method, body, headers });
  };
  return { dir, app, cookie, token, call };
}

// 发送前 N 字节后强行断开，模拟手机在 Wi-Fi 上掉线
function uploadThenAbort(app, { cookie, token }, id, payload, sendBytes) {
  return new Promise(resolve => {
    const req = request(`${app.origin}/api/videos/${id}/file`, {
      method: 'PUT',
      headers: {
        cookie, origin: app.origin, 'x-library-token': token,
        'content-type': 'application/octet-stream',
        'content-length': payload.length
      }
    });
    req.on('error', () => {});
    req.on('close', () => resolve());
    req.write(payload.subarray(0, sendBytes));
    setTimeout(() => req.destroy(), 60);
  });
}

test('上传中断后，服务端保留已收字节并允许从断点续传', async t => {
  const f = await fixture(t);

  // 用一个有明显内容差异的载荷，便于校验最终字节一致
  const payload = Buffer.alloc(300 * 1024);
  for (let i = 0; i < payload.length; i++) payload[i] = i % 251;
  const expectHash = createHash('sha256').update(payload).digest('hex');

  const created = await (await f.call('/api/videos', 'POST', { originalName: 'resume.webm', expectedSize: payload.length })).json();
  const id = created.id;

  // --- 1. 传一部分就断开 ---
  const sentFirst = 120 * 1024;
  await uploadThenAbort(f.app, f, id, payload, sentFirst);
  await new Promise(r => setTimeout(r, 150));

  // --- 2. 服务端应保留前缀并报出已收字节数 ---
  const state = await (await f.call(`/api/videos/${id}`)).json();
  assert.equal(state.state, 'uploading', '中断后仍应处于上传中，记录不能被清掉');
  assert.ok(state.receivedBytes > 0, `应保留已接收的字节，实际 receivedBytes=${state.receivedBytes}`);
  assert.ok(state.receivedBytes <= sentFirst, `已收字节不应超过实际发出的量：${state.receivedBytes} vs ${sentFirst}`);
  const offset = state.receivedBytes;
  assert.ok(offset > 0);

  // --- 3. 从断点续传剩余部分 ---
  const rest = payload.subarray(offset);
  const resume = await f.call(`/api/videos/${id}/file`, 'PUT', rest, { 'x-upload-offset': String(offset) });
  const resumeText = await resume.text();
  assert.equal(resume.status, 200, `续传应成功，实际 ${resume.status} ${resumeText}`);
  const done = JSON.parse(resumeText);
  assert.equal(done.state, 'ready');
  assert.equal(done.size, payload.length, '落盘大小应等于原始文件大小');

  // --- 4. 内容必须逐字节一致（这是续传唯一真正重要的断言）---
  const downloaded = Buffer.from(await (await f.call(`/media/${id}`)).arrayBuffer());
  assert.equal(downloaded.length, payload.length);
  assert.equal(createHash('sha256').update(downloaded).digest('hex'), expectHash, '续传后的内容必须与源文件完全一致');
});

test('续传位置与磁盘实际不符时不会写坏文件，而是从头重来', async t => {
  const f = await fixture(t);
  const payload = Buffer.from('0123456789abcdefghij');
  const created = await (await f.call('/api/videos', 'POST', { originalName: 'mismatch.webm', expectedSize: payload.length })).json();
  const id = created.id;

  // 声称从第 10 字节继续，但服务端并没有任何已收内容 → 必须忽略该偏移并从头写
  const res = await f.call(`/api/videos/${id}/file`, 'PUT', payload, { 'x-upload-offset': '10' });
  assert.equal(res.status, 200);
  const done = await res.json();
  assert.equal(done.size, payload.length);
  const downloaded = Buffer.from(await (await f.call(`/media/${id}`)).arrayBuffer());
  assert.equal(downloaded.toString(), payload.toString(), '内容必须完整正确，不能因错误偏移而错位');
});

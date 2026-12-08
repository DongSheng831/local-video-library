import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { webcrypto } from 'node:crypto';
import { createApp } from '../src/server.mjs';
import { isFolderVideoName, parseFolderClassification } from '../public/upload.js';

test('parseFolderClassification 与 isFolderVideoName 正确映射各级目录结构', () => {
  assert.equal(isFolderVideoName('movie.MP4'), true);
  assert.equal(isFolderVideoName('clip.mov'), true);
  assert.equal(isFolderVideoName('readme.txt'), false);

  assert.deepEqual(parseFolderClassification('旅游/2025/日本/clip.mp4', 'first'), {
    groupName: '旅游',
    tags: ['2025', '日本']
  });
  assert.deepEqual(parseFolderClassification('旅游\\2025\\日本\\clip.mp4', 'leaf'), {
    groupName: '日本',
    tags: ['旅游', '2025']
  });
  assert.deepEqual(parseFolderClassification('旅游/2025/clip.mp4', 'tagsOnly'), {
    groupName: null,
    tags: ['旅游', '2025']
  });
  assert.deepEqual(parseFolderClassification('旅游/2025/clip.mp4', 'manual'), {
    groupName: null,
    tags: []
  });
  assert.deepEqual(parseFolderClassification('root_clip.mp4', 'first'), {
    groupName: null,
    tags: []
  });
  // 忽略大小写去重子目录标签
  assert.deepEqual(parseFolderClassification('Trip/2025/trip/clip.mp4', 'first'), {
    groupName: 'Trip',
    tags: ['2025', 'trip']
  });
  assert.deepEqual(parseFolderClassification('Trip/Tokyo/tokyo/clip.mp4', 'first'), {
    groupName: 'Trip',
    tags: ['Tokyo']
  });
});

test('POST /api/groups/ensure 幂等创建并大小写不敏感复用已有分组，且受安全保护', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ensure-groups-'));
  const app = createApp({ dataDir: dir, port: 0 });
  await app.start();
  const home = await fetch(app.origin);
  const cookie = home.headers.get('set-cookie').split(';')[0];
  const token = (await (await fetch(`${app.origin}/api/session`, { headers: { cookie } })).json()).token;
  t.after(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }); });

  assert.equal((await fetch(`${app.origin}/api/groups/ensure`, { method: 'POST', body: '{}' })).status, 401);
  assert.equal((await fetch(`${app.origin}/api/groups/ensure`, {
    method: 'POST',
    headers: { cookie, origin: 'https://evil.example', 'x-library-token': token, 'content-type': 'application/json' },
    body: JSON.stringify({ names: ['Travel'] })
  })).status, 403);

  const firstRes = await (await fetch(`${app.origin}/api/groups/ensure`, {
    method: 'POST',
    headers: { cookie, origin: app.origin, 'x-library-token': token, 'content-type': 'application/json' },
    body: JSON.stringify({ names: ['Travel', 'Study', 'travel'] })
  })).json();
  assert.equal(firstRes.groups.length, 2);
  assert.equal(firstRes.groups[0].created, true);
  assert.equal(firstRes.groups[1].created, true);

  const secondRes = await (await fetch(`${app.origin}/api/groups/ensure`, {
    method: 'POST',
    headers: { cookie, origin: app.origin, 'x-library-token': token, 'content-type': 'application/json' },
    body: JSON.stringify({ names: ['TRAVEL', 'NewGroup'] })
  })).json();
  assert.equal(secondRes.groups[0].created, false);
  assert.equal(secondRes.groups[0].id, firstRes.map.travel);
  assert.equal(secondRes.groups[1].created, true);
});

test('upload.js 按文件夹上传自动创建分组、写入标签并跳过非视频文件，普通文件保持原行为', async () => {
  const elements = new Map(), requests = [], created = [], calls = [];
  const el = id => {
    if (!elements.has(id)) elements.set(id, { value: '', textContent: '', innerHTML: '', hidden: false, open: false, style: {}, classList: { add() {}, remove() {} }, querySelector(sel) { return el(id + sel); }, showModal() { this.open = true; }, click() { this.onclick?.(); } });
    return elements.get(id);
  };
  el('upload-folder-mode').value = 'first';

  class XHR {
    upload = {}; status = 0; responseText = '';
    open(method, path) { this.path = path; }
    setRequestHeader() {}
    send(file) { this.file = file; requests.push(this); }
    finish(status = 200, value = {}) { this.status = status; this.responseText = JSON.stringify(value); this.onload(); }
  }

  const document = {
    getElementById: el,
    addEventListener() {},
    createElement() {
      const listeners = {};
      return {
        muted: false, playsInline: false, preload: '', duration: 0, videoWidth: 0, readyState: 2,
        addEventListener(name, fn) { listeners[name] = fn; }, removeEventListener(name) { delete listeners[name]; },
        set src(_) { queueMicrotask(() => listeners.loadedmetadata?.()); }, removeAttribute() {}, load() {}
      };
    }
  };
  const source = readFileSync(new URL('../public/upload.js', import.meta.url), 'utf8')
    .replace(/^import .*;\s*$/gm, '')
    .replace(/export (async )?function /g, (_, asyncPrefix) => `${asyncPrefix || ''}function `)
    .replace(/export const /g, 'const ');
  const sandbox = {
    document, window: { addEventListener() {} }, XMLHttpRequest: XHR, crypto: webcrypto,
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    setTimeout, clearTimeout, queueMicrotask,
    bytes: n => `${n} B`, escapeHtml: String, icon: () => '', toast() {}, authHeaders: () => ({}),
    api: async (path, method, body) => {
      calls.push({ path, method, body });
      if (path === '/api/groups/ensure') {
        return {
          groups: body.names.map((name, i) => ({ id: `gid-${i + 1}`, name, created: true })),
          map: Object.fromEntries(body.names.map((name, i) => [name.toLowerCase(), `gid-${i + 1}`]))
        };
      }
      if (path === '/api/videos' && method === 'POST') {
        created.push(body);
        return { id: `vid-${created.length}` };
      }
      return {};
    }
  };

  runInNewContext(source + '\nextractPreview=async()=>({duration:5,width:320,height:180,cover:null});this.factory=setupUploads;', sandbox);
  const uploads = sandbox.factory({ currentGroup: () => '', refresh: async () => {} });
  const tick = () => new Promise(resolve => setImmediate(resolve));

  uploads.addFiles([
    { name: 'a.mp4', size: 100, webkitRelativePath: '旅行/2025/a.mp4' },
    { name: 'note.txt', size: 20, webkitRelativePath: '旅行/note.txt' }
  ], { fromFolder: true });
  await tick();
  await tick();

  assert.equal(calls.some(c => c.path === '/api/groups/ensure'), true);
  assert.equal(created.length, 1);
  assert.equal(created[0].originalName, 'a.mp4');
  assert.equal(created[0].groupId, 'gid-1');
  assert.deepEqual([...created[0].tags], ['2025']);
  assert.equal(requests.length, 1);
  requests[0].finish();
  await tick();
  await tick();
  assert.match(el('upload-summary').textContent, /已保存 1/);
});

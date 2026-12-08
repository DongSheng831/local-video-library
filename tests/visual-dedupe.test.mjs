import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { webcrypto } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/server.mjs';
import { openStore } from '../src/store.mjs';
import { FRAME_SIZE, computeFrameFeatures, mergeFrameFeatures, compareDuplicateCandidates } from '../public/visual-hash.js';

const FFMPEG = fileURLToPath(new URL('../tools/ffmpeg/ffmpeg.exe', import.meta.url));
const FFPROBE = fileURLToPath(new URL('../tools/ffmpeg/ffprobe.exe', import.meta.url));

function makePatternPixels(fn) {
  const buf = new Uint8Array(FRAME_SIZE * FRAME_SIZE * 3);
  for (let y = 0; y < FRAME_SIZE; y++) {
    for (let x = 0; x < FRAME_SIZE; x++) {
      const [r, g, b] = fn(x, y);
      const idx = (y * FRAME_SIZE + x) * 3;
      buf[idx] = r;
      buf[idx + 1] = g;
      buf[idx + 2] = b;
    }
  }
  return buf;
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

test('compareDuplicateCandidates 能区分真重复与不同时长/不同方向/平淡画面', () => {
  const f1 = computeFrameFeatures(makePatternPixels((x, y) => [240 - x * 12, 30 + y * 10, 40]), 3);
  const f2 = computeFrameFeatures(makePatternPixels((x, y) => [40 + x * 12, 220 - y * 10, 180]), 3);
  const f1Near = computeFrameFeatures(makePatternPixels((x, y) => [236 - x * 12, 34 + y * 10, 43]), 3);

  const a = { ...mergeFrameFeatures([f1, f2]), duration: 60, width: 1280, height: 720 };
  const bSame = { ...mergeFrameFeatures([f1Near, f2]), duration: 60.4, width: 1920, height: 1080 };
  const high = compareDuplicateCandidates(a, bSame);
  assert.equal(high.matched, true);
  assert.equal(high.confidence, 'high');
  assert.ok(high.score >= 85);

  // 时长相差过大不判为重复
  const diffDur = compareDuplicateCandidates(a, { ...bSame, duration: 180 });
  assert.equal(diffDur.matched, false);

  // 横竖屏不同不判为重复
  const diffOrient = compareDuplicateCandidates(a, { ...bSame, width: 1080, height: 1920 });
  assert.equal(diffOrient.matched, false);

  // 纯色/黑屏平淡指纹不判为重复
  const flatRes = compareDuplicateCandidates({ ...a, flat: true }, bSame);
  assert.equal(flatRes.matched, false);
});

test('上传不同指纹但重编码的同画面 MP4：正常入库并返回疑似重复候选，且保鲜指纹 mtime', { skip: !existsSync(FFMPEG) || !existsSync(FFPROBE) }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'visual-dedupe-http-'));
  let app;
  t.after(async () => {
    try { if (app) await app.close(); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  });

  app = createApp({ dataDir: dir, port: 0, ffmpeg: FFMPEG, ffprobe: FFPROBE });
  const origin = await app.start();
  const home = await fetch(`${origin}/`);
  const cookie = home.headers.get('set-cookie').split(';')[0];
  const token = (await (await fetch(`${origin}/api/session`, { headers: { Cookie: cookie } })).json()).token;
  const headers = { Cookie: cookie, Origin: origin, 'X-Library-Token': token };

  async function upload(name, buf, title) {
    const created = await (await fetch(`${origin}/api/videos`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ originalName: name, title, expectedSize: buf.length })
    })).json();
    const res = await fetch(`${origin}/api/videos/${created.id}/file`, {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/octet-stream' },
      body: buf
    });
    assert.equal(res.status, 200);
    return res.json();
  }

  const origPath = join(dir, 'orig.mp4');
  const reencPath = join(dir, 'reenc.mp4');
  const diffPath = join(dir, 'diff.mp4');

  // 原片（testsrc2，duration=4 覆盖多帧抽取路径）
  execFileSync(FFMPEG, [
    '-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=10:duration=4',
    '-c:v', 'libx264', '-crf', '18', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', origPath
  ], { windowsHide: true, timeout: 15000 });

  // 重编码同内容副本（不同编码参数 + 分辨率缩放，确保 SHA-256 与文件大小完全不同）
  execFileSync(FFMPEG, [
    '-y', '-v', 'error', '-i', origPath,
    '-vf', 'scale=128x96',
    '-c:v', 'libx264', '-crf', '28', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', reencPath
  ], { windowsHide: true, timeout: 15000 });

  // 同长度但画面完全不同的视频
  execFileSync(FFMPEG, [
    '-y', '-v', 'error', '-f', 'lavfi', '-i', 'mandelbrot=size=160x120:rate=10:end_pts=4',
    '-t', '4', '-c:v', 'libx264', '-crf', '22', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', diffPath
  ], { windowsHide: true, timeout: 15000 });

  const origBuf = readFileSync(origPath);
  const reencBuf = readFileSync(reencPath);
  const diffBuf = readFileSync(diffPath);
  assert.notEqual(sha256(origBuf), sha256(reencBuf));

  const first = await upload('orig.mp4', origBuf, '原始测试片');
  assert.equal(Boolean(first.duplicate), false);
  assert.equal(first.similarDuplicates, undefined);

  const second = await upload('reenc.mp4', reencBuf, '转码后的副本');
  assert.equal(Boolean(second.duplicate), false, '不同指纹的视频不应被直接跳过');
  assert.equal(second.state, 'ready');
  assert.ok(Array.isArray(second.similarDuplicates) && second.similarDuplicates.length === 1);
  assert.equal(second.similarDuplicates[0].id, first.id);
  assert.equal(second.similarDuplicates[0].confidence, 'high');
  assert.ok(second.similarDuplicates[0].score >= 85);

  const third = await upload('diff.mp4', diffBuf, '完全不同的视频');
  assert.equal(Boolean(third.duplicate), false);
  assert.equal(third.similarDuplicates, undefined);

  // 关闭服务后，测试 applyCompressedVideo 会同步更新 video_fingerprints.mtime
  await app.close();
  app = null;

  const store = openStore(dir, { ffmpeg: FFMPEG, ffprobe: FFPROBE });
  try {
    const newMtime = statSync(store.videoPath(first.id)).mtimeMs + 5000;
    store.applyCompressedVideo(first.id, {
      beforeHash: first.contentHash,
      afterHash: 'a'.repeat(64),
      size: origBuf.length - 100,
      mtimeMs: newMtime,
      width: 160,
      height: 120,
      originalSize: origBuf.length
    });
  } finally {
    store.close();
  }

  const db = new DatabaseSync(join(dir, 'library.sqlite'), { readOnly: true });
  try {
    const fpRow = db.prepare("SELECT mtime, source FROM video_fingerprints WHERE videoId=?").get(first.id);
    assert.equal(fpRow.source, 'ffmpeg');
    assert.ok(fpRow.mtime > 0);
  } finally {
    db.close();
  }
});

test('upload.js 上传结果展示疑似画面重复提示，支持查看原视频、保留两者与删除刚上传的', async () => {
  const elements = new Map();
  const requests = [];
  const calls = [];
  const opened = [];
  const toasts = [];
  const el = id => {
    if (!elements.has(id)) {
      elements.set(id, {
        value: '', textContent: '', innerHTML: '', hidden: false, open: false,
        style: {}, classList: { add() {}, remove() {} },
        querySelector(sel) { return el(id + sel); },
        showModal() { this.open = true; },
        click() { this.onclick?.(); }
      });
    }
    return elements.get(id);
  };
  class XHR {
    upload = {}; status = 0; responseText = '';
    open(m, path) { this.path = path; }
    setRequestHeader() {}
    send(file) { this.file = file; requests.push(this); }
    finish(status = 200, value = {}) { this.status = status; this.responseText = JSON.stringify(value); this.onload(); }
  }
  const source = readFileSync(new URL('../public/upload.js', import.meta.url), 'utf8')
    .replace(/^import .*;\s*$/gm, '')
    .replace(/export (async )?function /g, (_, asyncPrefix) => `${asyncPrefix || ''}function `);

  let createdSeq = 0;
  const sandbox = {
    document: {
      getElementById: el,
      addEventListener() {},
      createElement() {
        const listeners = {};
        return {
          muted: false, playsInline: false, preload: '', duration: 0, videoWidth: 0, readyState: 2,
          addEventListener(name, fn) { listeners[name] = fn; },
          removeAttribute() {}, load() {},
          set src(_) { queueMicrotask(() => listeners.loadedmetadata?.()); }
        };
      }
    },
    window: { addEventListener() {} },
    XMLHttpRequest: XHR,
    crypto: webcrypto,
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    setTimeout, clearTimeout, queueMicrotask,
    bytes: n => `${n} B`, escapeHtml: String, icon: () => '',
    toast: msg => toasts.push(msg),
    authHeaders: () => ({}),
    api: async (path, method, body) => {
      calls.push({ path, method, body });
      if (method === 'POST') return { id: String(++createdSeq) };
      return {};
    }
  };
  runInNewContext(`${source}\nextractPreview = async () => ({ duration: 75, width: 720, height: 1280, cover: null });\nthis.factory = setupUploads;`, sandbox);
  const uploads = sandbox.factory({ currentGroup: () => '', refresh: async () => {}, openVideo: id => opened.push(id) });
  const tick = () => new Promise(r => setImmediate(r));

  uploads.addFiles([{ name: 'reencoded-a.mp4', size: 1234 }, { name: 'reencoded-b.mp4', size: 2345 }]);
  await tick();

  requests[0].finish(200, {
    id: '1', state: 'ready',
    similarDuplicates: [{ id: 'orig-1', title: '原视频A', size: 5000, duration: 75, score: 97, confidence: 'high' }]
  });
  requests[1].finish(200, {
    id: '2', state: 'ready',
    similarDuplicates: [{ id: 'orig-2', title: '原视频B', size: 6000, duration: 80, score: 93, confidence: 'high' }]
  });
  await tick();
  await tick();

  assert.match(el('upload-summary').textContent, /已保存 2/);
  assert.match(el('upload-summary').textContent, /疑似画面重复 2/);
  const listEl = el('upload-list');
  assert.match(listEl.innerHTML, /疑似与「原视频A」画面重复/);
  assert.match(listEl.innerHTML, /查看原视频/);
  assert.match(listEl.innerHTML, /保留两者/);
  assert.match(listEl.innerHTML, /删除刚上传的/);

  const matchOpen = /data-dup-open="([^"]+)"/.exec(listEl.innerHTML);
  const matchDel = /data-dup-delete-new="([^"]+)"/.exec(listEl.innerHTML);
  const matchKeepAll = [...listEl.innerHTML.matchAll(/data-dup-keep="([^"]+)"/g)];
  assert.ok(matchOpen && matchDel && matchKeepAll.length === 2);

  // 点击查看原视频
  await listEl.onclick({ target: { closest: sel => sel === '[data-dup-open]' ? { dataset: { dupOpen: matchOpen[1] } } : null } });
  assert.deepEqual(opened, ['orig-1']);

  // 第一条点「删除刚上传的」
  await listEl.onclick({ target: { closest: sel => sel === '[data-dup-delete-new]' ? { dataset: { dupDeleteNew: matchDel[1] } } : null } });
  assert.ok(calls.some(c => c.method === 'DELETE' && c.path === '/api/videos/1'));
  assert.match(listEl.innerHTML, /已删除刚上传的重复视频，保留库内原视频/);
  assert.match(el('upload-summary').textContent, /疑似画面重复 1/);

  // 第二条点「保留两者」
  await listEl.onclick({ target: { closest: sel => sel === '[data-dup-keep]' ? { dataset: { dupKeep: matchKeepAll[1][1] } } : null } });
  assert.match(listEl.innerHTML, /已确认保留两者/);
  assert.doesNotMatch(el('upload-summary').textContent, /疑似画面重复/);
  assert.ok(toasts.some(m => /已删除刚上传的重复视频/.test(m)));
});


test('upload.js 疑似重复同时展示新旧双卡预览、支持并排同步播放对比与删除库内旧视频', async () => {
  const elements = new Map();
  const requests = [];
  const calls = [];
  const el = id => {
    if (!elements.has(id)) {
      const listeners = {};
      elements.set(id, {
        value: '', textContent: '', innerHTML: '', hidden: false, open: false, checked: true,
        paused: true, muted: false, currentTime: 0, src: '',
        style: {}, classList: { add() {}, remove() {} },
        listeners,
        addEventListener(k, fn) { (listeners[k] ??= []).push(fn); },
        setAttribute() {},
        removeAttribute(name) { if (name === 'src') this.src = ''; },
        load() {},
        pause() { this.paused = true; },
        play() { this.paused = false; return Promise.resolve(); },
        querySelector(sel) { return el(id + sel); },
        showModal() { this.open = true; },
        close() { this.open = false; for (const fn of listeners.close ?? []) fn(); },
        click() { this.onclick?.(); }
      });
    }
    return elements.get(id);
  };
  class XHR {
    upload = {}; status = 0; responseText = '';
    open(m, path) { this.path = path; }
    setRequestHeader() {}
    send(file) { this.file = file; requests.push(this); }
    finish(status = 200, value = {}) { this.status = status; this.responseText = JSON.stringify(value); this.onload(); }
  }
  const source = readFileSync(new URL('../public/upload.js', import.meta.url), 'utf8')
    .replace(/^import .*;\s*$/gm, '')
    .replace(/export (async )?function /g, (_, asyncPrefix) => `${asyncPrefix || ''}function `);

  let createdSeq = 0;
  const sandbox = {
    document: {
      getElementById: el,
      addEventListener() {},
      createElement() {
        const listeners = {};
        return {
          muted: false, playsInline: false, preload: '', duration: 0, videoWidth: 0, readyState: 2,
          addEventListener(name, fn) { listeners[name] = fn; },
          removeAttribute() {}, load() {},
          set src(_) { queueMicrotask(() => listeners.loadedmetadata?.()); }
        };
      }
    },
    window: { addEventListener() {} },
    XMLHttpRequest: XHR,
    crypto: webcrypto,
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    setTimeout, clearTimeout, queueMicrotask,
    bytes: n => `${n} B`, escapeHtml: String, icon: () => '',
    toast() {},
    authHeaders: () => ({}),
    api: async (path, method, body) => {
      calls.push({ path, method, body });
      if (method === 'POST') return { id: String(++createdSeq) };
      return {};
    }
  };
  runInNewContext(`${source}\nextractPreview = async () => ({ duration: 75, width: 720, height: 1280, cover: null });\nthis.factory = setupUploads;`, sandbox);
  const uploads = sandbox.factory({ currentGroup: () => '', refresh: async () => {}, openVideo() {} });
  const tick = () => new Promise(r => setImmediate(r));

  uploads.addFiles([{ name: 'reencoded-a.mp4', size: 1234 }, { name: 'reencoded-b.mp4', size: 2345 }]);
  await tick();

  requests[0].finish(200, {
    id: '1', state: 'ready',
    similarDuplicates: [{ id: 'orig-1', title: '原视频A', size: 5000, duration: 75, width: 1080, height: 1920, score: 97, confidence: 'high' }]
  });
  requests[1].finish(200, {
    id: '2', state: 'ready',
    similarDuplicates: [{ id: 'orig-2', title: '原视频B', size: 6000, duration: 80, width: 1080, height: 1920, score: 93, confidence: 'high' }]
  });
  await tick();
  await tick();

  const listEl = el('upload-list');
  // 1. 内联双卡同时展示「刚上传」和「库内已有」两个视频
  assert.match(listEl.innerHTML, /upload-dup-pair/);
  assert.match(listEl.innerHTML, /刚上传/);
  assert.match(listEl.innerHTML, /库内已有/);
  assert.match(listEl.innerHTML, /\/media\/1#t=0\.5/);
  assert.match(listEl.innerHTML, /\/media\/orig-1#t=0\.5/);
  assert.match(listEl.innerHTML, /并排播放对比/);
  assert.match(listEl.innerHTML, /删除库内旧的/);

  // 2. 点击「并排播放对比」打开双视频同步对比弹窗
  const matchCompare = /data-dup-compare="([^"]+)"/.exec(listEl.innerHTML);
  assert.ok(matchCompare);
  await listEl.onclick({ target: { closest: sel => sel === '[data-dup-compare]' ? { dataset: { dupCompare: matchCompare[1] } } : null } });

  const cmpDialog = el('dup-compare-dialog');
  assert.equal(cmpDialog.open, true);
  assert.equal(el('dup-compare-new-video').src, '/media/1?cmp=new');
  assert.equal(el('dup-compare-old-video').src, '/media/orig-1?cmp=old');
  assert.equal(el('dup-compare-new-name').textContent, 'reencoded-a.mp4');
  assert.equal(el('dup-compare-old-name').textContent, '原视频A');
  assert.equal(el('dup-compare-badge').textContent, '相似度 97%');

  // 3. 同步播放 / 静音切换 / 关闭清理
  el('dup-sync-play').onclick();
  assert.equal(el('dup-compare-new-video').paused, false);
  assert.equal(el('dup-compare-old-video').paused, false);
  assert.equal(el('dup-sync-play').textContent, '同步暂停');

  el('dup-sync-mute').onclick();
  assert.equal(el('dup-compare-new-video').muted, false);
  assert.equal(el('dup-compare-old-video').muted, false);

  cmpDialog.close();
  assert.equal(el('dup-compare-new-video').paused, true);
  assert.equal(el('dup-compare-old-video').paused, true);
  assert.equal(el('dup-compare-new-video').src, '');
  assert.equal(el('dup-compare-old-video').src, '');

  // 4. 点击「删除库内旧的」删除 orig-2 并保留刚上传的视频
  const delOldMatches = [...listEl.innerHTML.matchAll(/data-dup-delete-old="([^"]+)"/g)];
  assert.equal(delOldMatches.length, 2);
  await listEl.onclick({ target: { closest: sel => sel === '[data-dup-delete-old]' ? { dataset: { dupDeleteOld: delOldMatches[1][1] } } : null } });
  assert.ok(calls.some(c => c.method === 'DELETE' && c.path === '/api/videos/orig-2'));
  assert.match(listEl.innerHTML, /已删除库内旧视频，保留刚上传的视频/);
});


test('clusterDuplicates 按内容指纹聚类、区分严格度、推荐保留高画质并过滤已忽略配对', async () => {
  const { clusterDuplicates, duplicatePairKey } = await import('../public/visual-hash.js');
  const f1 = computeFrameFeatures(makePatternPixels((x, y) => [240 - x * 12, 30 + y * 10, 40]), 3);
  const f2 = computeFrameFeatures(makePatternPixels((x, y) => [40 + x * 12, 220 - y * 10, 180]), 3);
  const f1Near = computeFrameFeatures(makePatternPixels((x, y) => [236 - x * 12, 34 + y * 10, 43]), 3);
  const fOther = computeFrameFeatures(makePatternPixels((x, y) => [10 + x * 5, 10 + y * 5, 240]), 3);

  const items = [
    { id: 'v-low', ...mergeFrameFeatures([f1, f2]), duration: 60, width: 1280, height: 720, size: 1000, createdAt: 1 },
    { id: 'v-hd', ...mergeFrameFeatures([f1Near, f2]), duration: 60.2, width: 1920, height: 1080, size: 2500, createdAt: 2 },
    { id: 'v-diff', ...mergeFrameFeatures([fOther, fOther]), duration: 60, width: 1920, height: 1080, size: 3000, createdAt: 3 }
  ];

  const res = clusterDuplicates(items, { sensitivity: 'standard' });
  assert.equal(res.groups.length, 1);
  assert.equal(res.groups[0].members[0].item.id, 'v-hd', '应推荐保留更高分辨率的视频');
  assert.equal(res.groups[0].members[0].recommendedKeep, true);
  assert.equal(res.groups[0].members[1].recommendedKeep, false);
  assert.equal(res.reclaimableBytes, 1000);

  const dismissed = new Set([duplicatePairKey('v-low', 'v-hd')]);
  const afterDismiss = clusterDuplicates(items, { sensitivity: 'standard', dismissedPairs: dismissed });
  assert.equal(afterDismiss.groups.length, 0);
});

test('HTTP /api/triage/duplicates 支持内容排重、忽略非重复配对与恢复已忽略', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'content-dedupe-api-'));
  let app;
  t.after(async () => {
    try { if (app) await app.close(); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  });

  app = createApp({ dataDir: dir, port: 0 });
  const origin = await app.start();
  const home = await fetch(`${origin}/`);
  const cookie = home.headers.get('set-cookie').split(';')[0];
  const token = (await (await fetch(`${origin}/api/session`, { headers: { Cookie: cookie } })).json()).token;
  const headers = { Cookie: cookie, Origin: origin, 'X-Library-Token': token, 'Content-Type': 'application/json' };

  async function seedVideo(name, size) {
    const buf = Buffer.alloc(size, name.charCodeAt(0));
    const created = await (await fetch(`${origin}/api/videos`, {
      method: 'POST', headers, body: JSON.stringify({ originalName: name, title: name, expectedSize: buf.length })
    })).json();
    await fetch(`${origin}/api/videos/${created.id}/file`, {
      method: 'PUT', headers: { Cookie: cookie, Origin: origin, 'X-Library-Token': token, 'Content-Type': 'application/octet-stream' }, body: buf
    });
    await fetch(`${origin}/api/videos/${created.id}`, {
      method: 'PATCH', headers, body: JSON.stringify({ duration: 45, width: 1920, height: 1080 })
    });
    return created.id;
  }

  const idA = await seedVideo('a.mp4', 4096);
  const idB = await seedVideo('b.mp4', 8192);
  const f1 = computeFrameFeatures(makePatternPixels((x, y) => [240 - x * 12, 30 + y * 10, 40]), 3);
  const fp = mergeFrameFeatures([f1]);

  const fpRes = await fetch(`${origin}/api/triage/fingerprints`, {
    method: 'POST', headers,
    body: JSON.stringify({ items: [{ videoId: idA, ...fp }, { videoId: idB, ...fp }] })
  });
  assert.equal(fpRes.status, 200);

  const dup1 = await (await fetch(`${origin}/api/triage/duplicates?scope=all&sensitivity=standard`, { headers: { Cookie: cookie } })).json();
  assert.equal(dup1.groupCount, 1);
  assert.equal(dup1.groups[0].members[0].id, idB, '同分辨率下体积更大的推荐保留');

  const dismissRes = await fetch(`${origin}/api/triage/duplicates/dismiss`, {
    method: 'POST', headers, body: JSON.stringify({ ids: [idA, idB] })
  });
  assert.equal(dismissRes.status, 200);

  const dup2 = await (await fetch(`${origin}/api/triage/duplicates?scope=all&sensitivity=standard`, { headers: { Cookie: cookie } })).json();
  assert.equal(dup2.groupCount, 0);
  assert.equal(dup2.dismissedCount, 1);

  await fetch(`${origin}/api/triage/duplicates/reset-dismissed`, { method: 'POST', headers, body: '{}' });
  const dup3 = await (await fetch(`${origin}/api/triage/duplicates?scope=all&sensitivity=standard`, { headers: { Cookie: cookie } })).json();
  assert.equal(dup3.groupCount, 1);
});

test('dedupe.js 支持手动排除重复列表渲染、勾选建议删除项、并排对比与批量删除', async () => {
  const elements = new Map();
  const calls = [];
  const el = id => {
    if (!elements.has(id)) {
      const listeners = {};
      elements.set(id, {
        value: '', textContent: '', innerHTML: '', hidden: false, open: false, disabled: false, checked: true,
        paused: true, muted: false, currentTime: 0, src: '',
        style: {}, classList: { add() {}, remove() {}, toggle() {} },
        listeners,
        addEventListener(k, fn) { (listeners[k] ??= []).push(fn); },
        setAttribute() {},
        removeAttribute(name) { if (name === 'src') this.src = ''; },
        load() {},
        pause() { this.paused = true; },
        play() { this.paused = false; return Promise.resolve(); },
        showModal() { this.open = true; },
        close() { this.open = false; for (const fn of listeners.close ?? []) fn(); }
      });
    }
    return elements.get(id);
  };
  const source = readFileSync(new URL('../public/dedupe.js', import.meta.url), 'utf8')
    .replace(/^import .*;\s*$/gm, '')
    .replace(/export function /g, 'function ');
  let groupsPayload = [
    {
      id: 'dup-1', count: 2, maxScore: 98, confidence: 'high', reclaimableBytes: 1000,
      members: [
        { id: 'keep-1', title: '高清版', size: 3000, duration: 60, width: 1920, height: 1080, similarity: 100, recommendedKeep: true },
        { id: 'del-1', title: '压缩版', size: 1000, duration: 60, width: 1280, height: 720, similarity: 98, recommendedKeep: false }
      ]
    }
  ];
  const sandbox = {
    document: { getElementById: el, createElement: () => ({}) },
    setTimeout, clearTimeout,
    bytes: n => `${n} B`, duration: s => `${s}s`, escapeHtml: String, icon: () => '', toast() {},
    computeFrameFeatures: () => ({}), mergeFrameFeatures: () => ({}),
    api: async (path, method, body) => {
      calls.push({ path, method, body });
      if (path.startsWith('/api/triage/status')) return { indexed: 2, total: 2, pending: 0, job: { running: false } };
      if (path.startsWith('/api/triage/duplicates?')) return { groupCount: groupsPayload.length, duplicateVideoCount: groupsPayload.length * 2, reclaimableBytes: 1000, indexed: 2, unindexed: 0, dismissedCount: 0, groups: groupsPayload };
      if (path === '/api/videos/delete') { groupsPayload = []; return { ok: true }; }
      return { ok: true };
    }
  };
  runInNewContext(`${source}\nthis.factory = setupDedupe;`, sandbox);
  const dedupe = sandbox.factory({ refresh: async () => {}, confirmAction: async () => true, openVideo() {} });
  await dedupe.open();

  assert.equal(el('dedupe-dialog').open, true);
  assert.match(el('dedupe-list').innerHTML, /推荐保留/);
  assert.match(el('dedupe-list').innerHTML, /高清版/);
  assert.match(el('dedupe-list').innerHTML, /压缩版/);

  // 打开并排对比
  await el('dedupe-list').onclick({ target: { closest: sel => sel === '[data-dedupe-cmp-group]' ? { dataset: { dedupeCmpGroup: '0' } } : null } });
  assert.equal(el('dedupe-compare-dialog').open, true);
  assert.equal(el('dedupe-cmp-left-video').src, '/media/keep-1?dcmp=a');
  assert.equal(el('dedupe-cmp-right-video').src, '/media/del-1?dcmp=b');
  el('dedupe-compare-dialog').close();
  assert.equal(el('dedupe-cmp-left-video').src, '');

  // 一键勾选建议删除项并删除
  el('dedupe-select-recommended').onclick();
  assert.equal(el('dedupe-delete-selected').textContent, '删除已选 (1)');
  await el('dedupe-delete-selected').onclick();
  assert.ok(calls.some(c => c.path === '/api/videos/delete' && c.body.ids.includes('del-1')));
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/server.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const bundledFfmpeg = join(repoRoot, 'tools', 'ffmpeg', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
const ffmpegBin = existsSync(bundledFfmpeg) ? bundledFfmpeg : 'ffmpeg';

function buildTaggedMp4(outPath, { title, comment, artist, duration = 2, size = '128x72' }) {
  execFileSync(ffmpegBin, [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', `testsrc=size=${size}:rate=5:duration=${duration}`,
    '-metadata', `title=${title}`,
    '-metadata', `comment=${comment}`,
    '-metadata', `artist=${artist}`,
    '-pix_fmt', 'yuv420p', '-c:v', 'mpeg4', outPath
  ], { windowsHide: true, timeout: 15000 });
}

async function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cls-enhanced-'));
  const app = createApp({ dataDir: dir, port: 0, ...options });
  await app.start();
  const home = await fetch(app.origin);
  const cookie = home.headers.get('set-cookie').split(';')[0];
  const token = (await (await fetch(`${app.origin}/api/session`, { headers: { cookie } })).json()).token;
  t.after(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }); });
  return {
    dir, app, cookie, token,
    async call(path, method = 'GET', body) {
      const headers = { cookie, ...(method === 'GET' ? {} : { origin: app.origin, 'x-library-token': token }) };
      if (body && typeof body === 'object' && !(body instanceof Uint8Array)) {
        body = JSON.stringify(body);
        headers['content-type'] = 'application/json';
      }
      return fetch(`${app.origin}${path}`, { method, body, headers });
    },
    async upload(name, buf, meta = {}) {
      const res = await this.call('/api/videos', 'POST', { originalName: name, expectedSize: buf.length, ...meta });
      assert.equal(res.status, 201);
      const v = await res.json();
      const up = await this.call(`/api/videos/${v.id}/file`, 'PUT', buf);
      assert.equal(up.status, 200);
      return up.json();
    }
  };
}

test('支持 AND、正则、排除词、视频属性条件及按顺序优先命中', async t => {
  const f = await fixture(t, { ffprobe: null });
  const gShort = await (await f.call('/api/groups', 'POST', { name: '竖屏短片' })).json();
  const gVlog = await (await f.call('/api/groups', 'POST', { name: '旅拍正片' })).json();
  const gRegex = await (await f.call('/api/groups', 'POST', { name: '编号归档' })).json();

  const v1 = await f.upload('clip_portrait.mp4', Buffer.from('a'.repeat(1024)), { title: '街头随拍' });
  await f.call(`/api/videos/${v1.id}`, 'PATCH', { width: 720, height: 1280, duration: 25 });

  const v2 = await f.upload('travel_tokyo.mp4', Buffer.from('b'.repeat(2048)), { title: '旅行 Tokyo Vlog' });
  await f.call(`/api/videos/${v2.id}`, 'PATCH', { width: 1920, height: 1080, duration: 180 });

  const v3 = await f.upload('travel_tokyo_bts.mp4', Buffer.from('c'.repeat(2048)), { title: '旅行 Tokyo 花絮' });
  await f.call(`/api/videos/${v3.id}`, 'PATCH', { width: 1920, height: 1080, duration: 180 });

  const v4 = await f.upload('[CAM-2025]demo.mov', Buffer.from('d'.repeat(512)), { title: '素材' });
  await f.call(`/api/videos/${v4.id}`, 'PATCH', { width: 1280, height: 720, duration: 40 });

  // 拒绝语法错误或存在嵌套量词风险的正则表达式
  const badSyntax = await f.call('/api/classification', 'PUT', {
    applyToNewUploads: false,
    rules: [{ field: 'filename', matchMode: 'regex', keywords: ['[unclosed'], groupId: gRegex.id, enabled: true }]
  });
  assert.equal(badSyntax.status, 400);

  const unsafeRegex = await f.call('/api/classification', 'PUT', {
    applyToNewUploads: false,
    rules: [{ field: 'filename', matchMode: 'regex', keywords: ['(a+)+$'], groupId: gRegex.id, enabled: true }]
  });
  assert.equal(unsafeRegex.status, 400);

  // 保存组合规则，使用 conflictMode: 'first'（例如 v2 同时命中属性条件或正则时由顺序决定）
  const saveRes = await f.call('/api/classification', 'PUT', {
    applyToNewUploads: false,
    conflictMode: 'first',
    rules: [
      {
        field: 'attributes',
        keywords: [],
        groupId: gShort.id,
        enabled: true,
        conditions: { orientation: 'portrait', maxDuration: 60, minShortSide: 720, extensions: ['mp4'] }
      },
      {
        field: 'title',
        matchMode: 'all',
        keywords: ['旅行', 'tokyo'],
        excludeKeywords: ['花絮'],
        groupId: gVlog.id,
        enabled: true,
        conditions: { orientation: 'landscape', minDuration: 60 }
      },
      {
        field: 'filename',
        matchMode: 'regex',
        keywords: ['^\\[CAM-\\d{4}\\]'],
        groupId: gRegex.id,
        enabled: true,
        conditions: { extensions: ['mov'] }
      }
    ]
  });
  assert.equal(saveRes.status, 200);
  const saved = await saveRes.json();
  assert.equal(saved.conflictMode, 'first');

  const preview = await (await f.call('/api/classification/preview', 'POST', { scope: 'ungrouped' })).json();
  assert.equal(preview.changed, 3);
  assert.equal(preview.unmatched, 1); // v3 被排除词「花絮」排除

  const applied = await (await f.call('/api/classification/apply', 'POST', { token: preview.token })).json();
  assert.equal(applied.moved, 3);
  assert.equal((await (await f.call(`/api/videos/${v1.id}`)).json()).groupId, gShort.id);
  assert.equal((await (await f.call(`/api/videos/${v2.id}`)).json()).groupId, gVlog.id);
  assert.equal((await (await f.call(`/api/videos/${v3.id}`)).json()).groupId, null);
  assert.equal((await (await f.call(`/api/videos/${v4.id}`)).json()).groupId, gRegex.id);

  // 当同时命中两条规则时，skip 模式会记为冲突，first 模式会按顺序命中第一条
  const vBoth = await f.upload('[CAM-2026]vertical.mp4', Buffer.from('e'.repeat(1024)));
  await f.call(`/api/videos/${vBoth.id}`, 'PATCH', { width: 720, height: 1280, duration: 15 });

  await f.call('/api/classification', 'PUT', {
    applyToNewUploads: false,
    conflictMode: 'skip',
    rules: [
      { field: 'attributes', keywords: [], groupId: gShort.id, enabled: true, conditions: { orientation: 'portrait' } },
      { field: 'filename', matchMode: 'regex', keywords: ['^\\[CAM-'], groupId: gRegex.id, enabled: true }
    ]
  });
  const skipPreview = await (await f.call('/api/classification/preview', 'POST', { scope: 'ungrouped' })).json();
  assert.equal(skipPreview.conflicts, 1);
  assert.equal(skipPreview.changed, 0);

  await f.call('/api/classification', 'PUT', {
    applyToNewUploads: false,
    conflictMode: 'first',
    rules: [
      { field: 'attributes', keywords: [], groupId: gShort.id, enabled: true, conditions: { orientation: 'portrait' } },
      { field: 'filename', matchMode: 'regex', keywords: ['^\\[CAM-'], groupId: gRegex.id, enabled: true }
    ]
  });
  const firstPreview = await (await f.call('/api/classification/preview', 'POST', { scope: 'ungrouped' })).json();
  assert.equal(firstPreview.conflicts, 0);
  assert.equal(firstPreview.changed, 1);
  assert.equal(firstPreview.groups[0].id, gShort.id);
});

test('ffprobe 容器内嵌元数据扫描支持 metadata 规则与增量缓存', async t => {
  const f = await fixture(t);
  const gMeta = await (await f.call('/api/groups', 'POST', { name: '录屏归档' })).json();
  const mp4A = join(f.dir, 'meta_a.mp4');
  const mp4B = join(f.dir, 'meta_b.mp4');
  buildTaggedMp4(mp4A, { title: 'OBS Capture', comment: 'Source: ScreenRec-Alpha', artist: 'StudioA', size: '128x72' });
  buildTaggedMp4(mp4B, { title: 'Other Clip', comment: 'Camera Roll', artist: 'StudioB', size: '128x72' });

  const vA = await f.upload('random_001.mp4', readFileSync(mp4A), { title: '乱码文件名1' });
  const vB = await f.upload('random_002.mp4', readFileSync(mp4B), { title: '乱码文件名2' });

  const scanRes = await (await f.call('/api/classification/metadata/scan', 'POST', { scope: 'ungrouped' })).json();
  assert.equal(scanRes.ffprobeAvailable, true);

  let st = scanRes;
  const deadline = Date.now() + 15000;
  while (st.job?.running && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 100));
    st = await (await f.call('/api/classification/metadata/status?scope=ungrouped')).json();
  }
  assert.equal(st.job?.running, false);
  assert.equal(st.indexed, 2);
  assert.equal(st.pending, 0);

  // 也自动回填了缺失的时长与宽高
  const updatedA = await (await f.call(`/api/videos/${vA.id}`)).json();
  assert.equal(updatedA.width, 128);
  assert.equal(updatedA.height, 72);
  assert.ok(updatedA.duration > 0);

  // 第二次扫描命中增量缓存，pending 为 0
  const second = await (await f.call('/api/classification/metadata/scan', 'POST', { scope: 'ungrouped' })).json();
  assert.equal(second.pending, 0);

  await f.call('/api/classification', 'PUT', {
    applyToNewUploads: false,
    rules: [{ field: 'metadata', keywords: ['ScreenRec-Alpha'], groupId: gMeta.id, enabled: true }]
  });
  const preview = await (await f.call('/api/classification/preview', 'POST', { scope: 'ungrouped' })).json();
  assert.equal(preview.changed, 1);
  await f.call('/api/classification/apply', 'POST', { token: preview.token });
  assert.equal((await (await f.call(`/api/videos/${vA.id}`)).json()).groupId, gMeta.id);
  assert.equal((await (await f.call(`/api/videos/${vB.id}`)).json()).groupId, null);
});

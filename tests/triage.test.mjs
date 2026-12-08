import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createApp } from '../src/server.mjs';
import { FRAME_SIZE, computeFrameFeatures, mergeFrameFeatures } from '../public/visual-hash.js';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const bundledFfmpeg = join(repoRoot, 'tools', 'ffmpeg', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
const ffmpegBin = existsSync(bundledFfmpeg) ? bundledFfmpeg : 'ffmpeg';

function makePngBuffer(r, g, b) {
  // 最小可用 1x1 PNG 不足以避免 flat，这里仅用作合法 PNG 占位；指纹通过 /api/triage/fingerprints 或 ffmpeg 合成
  return Buffer.from(
    '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8cf' +
    'c000000301010018dd8db00000000049454e44ae426082',
    'hex'
  );
}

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

function buildSyntheticMp4(outPath, filterExpr) {
  execFileSync(ffmpegBin, [
    '-y', '-v', 'error', '-f', 'lavfi', '-i', filterExpr,
    '-t', '1', '-pix_fmt', 'yuv420p', '-c:v', 'mpeg4', outPath
  ], { windowsHide: true, timeout: 15000 });
}

async function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'triage-http-'));
  const app = createApp({ dataDir: dir, port: 0, ...options });
  await app.start();
  const home = await fetch(app.origin);
  const cookie = home.headers.get('set-cookie').split(';')[0];
  const token = (await (await fetch(`${app.origin}/api/session`, { headers: { cookie } })).json()).token;
  t.after(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }); });
  return {
    dir, app, cookie, token,
    async call(path, method = 'GET', body, extra = {}) {
      const headers = { cookie, ...(method === 'GET' ? {} : { origin: app.origin, 'x-library-token': token }), ...extra };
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

test('triage 路由强制会话与来源校验，并正确提供前端模块', async t => {
  const f = await fixture(t, { ffmpeg: null });
  assert.equal((await fetch(`${f.app.origin}/api/triage/queue`)).status, 401);
  assert.equal((await f.call('/api/triage/assign', 'POST', { ids: [], groupId: null }, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await f.call('/visual-hash.js')).status, 200);
  assert.equal((await f.call('/triage.js')).status, 200);
  assert.equal((await f.call('/dedupe.js')).status, 200);
});

test('ffmpeg 扫描提取多帧指纹并聚合同系列合成视频（独立临时目录）', async t => {
  const f = await fixture(t);
  const clipA = join(f.dir, 'syn_a.mp4');
  const clipB = join(f.dir, 'syn_b.mp4');
  const clipC = join(f.dir, 'syn_c.mp4');
  buildSyntheticMp4(clipA, 'testsrc=size=64x64:rate=5');
  buildSyntheticMp4(clipB, 'testsrc=size=64x64:rate=5,eq=brightness=0.04');
  buildSyntheticMp4(clipC, 'yuvtestsrc=size=64x64:rate=5,vflip');

  const vA = await f.upload('syn_a.mp4', readFileSync(clipA), { title: '合成系列A' });
  const vB = await f.upload('syn_b.mp4', readFileSync(clipB), { title: '合成系列B' });
  const vC = await f.upload('syn_c.mp4', readFileSync(clipC), { title: '合成独立C' });

  const scanRes = await (await f.call('/api/triage/scan', 'POST', { scope: 'ungrouped' })).json();
  assert.equal(scanRes.mode, 'ffmpeg');

  let status = scanRes;
  const deadline = Date.now() + 15000;
  while (status.job?.running && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 100));
    status = await (await f.call('/api/triage/status?scope=ungrouped')).json();
  }
  assert.equal(status.job?.running, false);
  assert.equal(status.indexed, 3);
  assert.equal(status.pending, 0);

  // 增量缓存验证：再次扫描不需要重复计算
  const second = await (await f.call('/api/triage/scan', 'POST', { scope: 'ungrouped' })).json();
  assert.equal(second.pending, 0);

  const clusters = await (await f.call('/api/triage/clusters?scope=ungrouped&preset=standard')).json();
  assert.equal(clusters.clusterCount, 1);
  assert.deepEqual(clusters.clusters[0].members.map(m => m.id).sort(), [vA.id, vB.id].sort());

  const similarA = await (await f.call(`/api/triage/similar/${vA.id}?scope=ungrouped&preset=standard`)).json();
  assert.equal(similarA.hasFingerprint, true);
  assert.deepEqual(similarA.items.map(x => x.id), [vB.id]);

  // sort=similar 队列把相似项排在相邻位置
  const queue = await (await f.call('/api/triage/queue?scope=ungrouped&sort=similar')).json();
  const posA = queue.items.findIndex(x => x.id === vA.id);
  const posB = queue.items.findIndex(x => x.id === vB.id);
  assert.equal(Math.abs(posA - posB), 1);
  assert.notEqual(queue.items.findIndex(x => x.id === vC.id), -1);
});

test('无 ffmpeg 时降级为浏览器封面扫描，支持超大批量 assign（>48）与原子回滚/撤销', async t => {
  const f = await fixture(t, { ffmpeg: null });
  const g1 = await (await f.call('/api/groups', 'POST', { name: '系列组' })).json();
  const g2 = await (await f.call('/api/groups', 'POST', { name: '待删组' })).json();

  const videos = [];
  for (let i = 0; i < 55; i++) {
    const v = await f.upload(`batch_${i}.mp4`, Buffer.from(`vid-${i}`));
    if (i < 2) {
      const coverRes = await f.call(`/api/videos/${v.id}/cover`, 'PUT', makePngBuffer(), { 'content-type': 'image/png' });
      assert.equal(coverRes.status, 200);
    }
    videos.push(v);
  }

  const scan = await (await f.call('/api/triage/scan', 'POST', { scope: 'ungrouped' })).json();
  assert.equal(scan.mode, 'browser-cover');
  assert.equal(scan.ffmpegAvailable, false);
  assert.deepEqual(scan.pendingIds.sort(), [videos[0].id, videos[1].id].sort());

  const fpA = mergeFrameFeatures([computeFrameFeatures(makePatternPixels((x, y) => [240 - x * 12, 30 + y * 10, 40]), 3)]);
  const fpB = mergeFrameFeatures([computeFrameFeatures(makePatternPixels((x, y) => [235 - x * 12, 34 + y * 10, 44]), 3)]);
  const saveFp = await f.call('/api/triage/fingerprints', 'POST', {
    items: [
      { videoId: videos[0].id, ...fpA },
      { videoId: videos[1].id, ...fpB }
    ]
  });
  assert.equal(saveFp.status, 200);

  const clusters = await (await f.call('/api/triage/clusters?scope=ungrouped&preset=standard')).json();
  assert.equal(clusters.clusterCount, 1);

  // 超过 48 个视频的整簇归类 + 打标签
  const allIds = videos.map(v => v.id);
  const assignRes = await (await f.call('/api/triage/assign', 'POST', {
    ids: allIds,
    groupId: g1.id,
    addTags: ['同系列', '精选']
  })).json();
  assert.equal(assignRes.updated, 55);
  assert.equal(assignRes.previous.length, 55);

  const checkOne = await (await f.call(`/api/videos/${videos[0].id}`)).json();
  assert.equal(checkOne.groupId, g1.id);
  assert.deepEqual(checkOne.tags, ['同系列', '精选']);

  // 超过 50 个标签上限时原子回滚
  const fullTags = Array.from({ length: 50 }, (_, idx) => `t${idx}`);
  await f.call(`/api/videos/${videos[0].id}`, 'PATCH', { tags: fullTags });
  const failAssign = await f.call('/api/triage/assign', 'POST', {
    ids: [videos[0].id, videos[1].id],
    groupId: g2.id,
    addTags: ['超限标签']
  });
  assert.equal(failAssign.status, 400);
  assert.equal((await (await f.call(`/api/videos/${videos[1].id}`)).json()).groupId, g1.id);

  // 撤销还原：即使其中一个目标的原分组已删除也优雅跳过而非整批报错
  await f.call(`/api/groups/${g2.id}`, 'DELETE');
  const restoreRes = await (await f.call('/api/triage/restore', 'POST', {
    entries: [
      { id: videos[1].id, groupId: null, tags: [] },
      { id: videos[2].id, groupId: g2.id }
    ]
  })).json();
  assert.equal(restoreRes.restored, 1);
  assert.equal(restoreRes.skipped, 1);
  const restoredV1 = await (await f.call(`/api/videos/${videos[1].id}`)).json();
  assert.equal(restoredV1.groupId, null);
  assert.deepEqual(restoredV1.tags, []);

  // 删除视频时清理缓存指纹
  await f.call(`/api/videos/${videos[0].id}`, 'DELETE');
  const db = new DatabaseSync(join(f.dir, 'library.sqlite'));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM video_fingerprints WHERE videoId=?').get(videos[0].id).n, 0);
  db.close();
});

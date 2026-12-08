import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FRAME_SIZE,
  computeFrameFeatures,
  mergeFrameFeatures,
  hammingDistanceHex,
  histogramIntersection,
  compareFingerprints,
  clusterVideos,
  orderBySimilarity
} from '../public/visual-hash.js';

function makePatternPixels(channels, fn) {
  const buf = new Uint8Array(FRAME_SIZE * FRAME_SIZE * channels);
  for (let y = 0; y < FRAME_SIZE; y++) {
    for (let x = 0; x < FRAME_SIZE; x++) {
      const [r, g, b] = fn(x, y);
      const idx = (y * FRAME_SIZE + x) * channels;
      buf[idx] = r;
      buf[idx + 1] = g;
      buf[idx + 2] = b;
      if (channels === 4) buf[idx + 3] = 255;
    }
  }
  return buf;
}

test('computeFrameFeatures 在 RGB 与 RGBA 通道下产生一致指纹，并识别纯色平淡帧', () => {
  const pattern = (x, y) => [Math.min(255, x * 16), Math.min(255, y * 16), (x + y) * 8];
  const f3 = computeFrameFeatures(makePatternPixels(3, pattern), 3);
  const f4 = computeFrameFeatures(makePatternPixels(4, pattern), 4);

  assert.equal(f3.hash, f4.hash);
  assert.equal(f3.hash.length, 16);
  assert.deepEqual(f3.histogram, f4.histogram);
  assert.equal(f3.histogram.reduce((a, b) => a + b, 0), 256);
  assert.equal(f3.flat, false);

  const flat = computeFrameFeatures(makePatternPixels(3, () => [8, 8, 8]), 3);
  assert.equal(flat.flat, true);
});

test('mergeFrameFeatures 自动过滤黑屏帧并保留有效帧直方图', () => {
  const valid = computeFrameFeatures(makePatternPixels(3, (x, y) => [20 + x * 14, 40 + y * 10, 120]), 3);
  const flat = computeFrameFeatures(makePatternPixels(3, () => [0, 0, 0]), 3);

  const merged = mergeFrameFeatures([flat, valid]);
  assert.equal(merged.flat, false);
  assert.deepEqual(merged.hashes, [valid.hash]);
  assert.equal(merged.histogram.reduce((a, b) => a + b, 0), 256);

  const allFlat = mergeFrameFeatures([flat]);
  assert.equal(allFlat.flat, true);
});

test('hammingDistanceHex、histogramIntersection 与 compareFingerprints 能区分相似与不同画面且屏蔽黑屏', () => {
  assert.equal(hammingDistanceHex('0000000000000000', 'ffffffffffffffff'), 64);
  assert.equal(hammingDistanceHex('0f0f0f0f0f0f0f0f', '0f0f0f0f0f0f0f0f'), 0);

  const base = mergeFrameFeatures([
    computeFrameFeatures(makePatternPixels(3, (x, y) => [240 - x * 12, 30 + y * 10, 40]), 3)
  ]);
  const near = mergeFrameFeatures([
    computeFrameFeatures(makePatternPixels(3, (x, y) => [235 - x * 12, 34 + y * 10, 44]), 3)
  ]);
  const opposite = mergeFrameFeatures([
    computeFrameFeatures(makePatternPixels(3, (x, y) => [20 + x * 12, 200 - y * 10, 220]), 3)
  ]);
  const black = mergeFrameFeatures([
    computeFrameFeatures(makePatternPixels(3, () => [2, 2, 2]), 3)
  ]);

  assert.equal(histogramIntersection(base.histogram, base.histogram), 1);
  assert.equal(compareFingerprints({ ...base, width: 1280, height: 720 }, { ...near, width: 1280, height: 720 }, 'standard').matched, true);
  assert.equal(compareFingerprints({ ...base, width: 1280, height: 720 }, { ...opposite, width: 1280, height: 720 }, 'standard').matched, false);
  assert.equal(compareFingerprints(black, black, 'loose').matched, false);
});

test('clusterVideos 与 orderBySimilarity 按度数种子聚类且不发生链式漂移', () => {
  const sceneA1 = mergeFrameFeatures([computeFrameFeatures(makePatternPixels(3, (x, y) => [240 - x * 14, 20 + y * 6, 30]), 3)]);
  const sceneA2 = mergeFrameFeatures([computeFrameFeatures(makePatternPixels(3, (x, y) => [236 - x * 14, 24 + y * 6, 32]), 3)]);
  const sceneA3 = mergeFrameFeatures([computeFrameFeatures(makePatternPixels(3, (x, y) => [232 - x * 14, 22 + y * 6, 35]), 3)]);
  const sceneB1 = mergeFrameFeatures([computeFrameFeatures(makePatternPixels(3, (x, y) => [10, 20 + x * 8, 240 - y * 14]), 3)]);
  const sceneB2 = mergeFrameFeatures([computeFrameFeatures(makePatternPixels(3, (x, y) => [14, 24 + x * 8, 236 - y * 14]), 3)]);
  const solo = mergeFrameFeatures([computeFrameFeatures(makePatternPixels(3, (x, y) => ((x >> 1) + (y >> 1)) % 2 ? [240, 200, 20] : [20, 220, 200]), 3)]);

  const items = [
    { id: 'a1', width: 1280, height: 720, ...sceneA1 },
    { id: 'solo', width: 1280, height: 720, ...solo },
    { id: 'b1', width: 1280, height: 720, ...sceneB1 },
    { id: 'a2', width: 1280, height: 720, ...sceneA2 },
    { id: 'b2', width: 1280, height: 720, ...sceneB2 },
    { id: 'a3', width: 1280, height: 720, ...sceneA3 }
  ];

  const { clusters, clusteredCount, unclusteredCount } = clusterVideos(items, 'standard');
  assert.equal(clusters.length, 2);
  assert.equal(clusteredCount, 5);
  assert.equal(unclusteredCount, 1);
  assert.deepEqual(clusters[0].members.map(m => m.item.id).sort(), ['a1', 'a2', 'a3']);
  assert.deepEqual(clusters[1].members.map(m => m.item.id).sort(), ['b1', 'b2']);

  const ordered = orderBySimilarity([
    ...items,
    { id: 'unindexed', width: 1280, height: 720, hashes: [], histogram: [], flat: true }
  ]);
  assert.equal(ordered.at(-1).id, 'unindexed');
  const firstThree = new Set(ordered.slice(0, 3).map(x => x.id));
  assert.deepEqual([...firstThree].sort(), ['a1', 'a2', 'a3']);
});

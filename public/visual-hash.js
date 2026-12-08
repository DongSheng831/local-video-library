// 纯数学视觉指纹与相似视频聚类算法（零 AI、零外部依赖，前后端共用）

export const FRAME_SIZE = 16;
export const FLAT_STD_THRESHOLD = 6;

function popcount32(x) {
  let n = x >>> 0;
  n = n - ((n >>> 1) & 0x55555555);
  n = (n & 0x33333333) + ((n >>> 2) & 0x33333333);
  return (((n + (n >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

/**
 * 从 16x16 图像字节计算 64-bit dHash、64-bin 量化 RGB 直方图和亮度标准差。
 * @param {Uint8Array|Uint8ClampedArray|number[]} pixels
 * @param {number} channels 3 (rgb24) 或 4 (rgba)
 */
export function computeFrameFeatures(pixels, channels = 3) {
  if (!pixels || (channels !== 3 && channels !== 4)) {
    throw new Error('像素通道数必须为 3 或 4');
  }
  const pixelCount = FRAME_SIZE * FRAME_SIZE;
  if (pixels.length < pixelCount * channels) {
    throw new Error('像素数据长度不足');
  }

  const luma = new Float64Array(pixelCount);
  const histogram = new Array(64).fill(0);
  let sum = 0;

  for (let i = 0; i < pixelCount; i++) {
    const offset = i * channels;
    const r = pixels[offset] & 0xff;
    const g = pixels[offset + 1] & 0xff;
    const b = pixels[offset + 2] & 0xff;
    const y = 0.299 * r + 0.587 * g + 0.114 * b;
    luma[i] = y;
    sum += y;
    const bin = ((r >> 6) << 4) | ((g >> 6) << 2) | (b >> 6);
    histogram[bin]++;
  }

  const mean = sum / pixelCount;
  let variance = 0;
  for (let i = 0; i < pixelCount; i++) {
    const diff = luma[i] - mean;
    variance += diff * diff;
  }
  const lumaStd = Math.sqrt(variance / pixelCount);
  const flat = lumaStd < FLAT_STD_THRESHOLD;

  // 将 16x16 亮度下采样到 9x8 网格并计算 64 位横向梯度 dHash
  const grid = new Float64Array(8 * 9);
  for (let row = 0; row < 8; row++) {
    const r0 = row * 2;
    const r1 = r0 + 1;
    for (let col = 0; col < 9; col++) {
      const cStart = Math.floor((col * FRAME_SIZE) / 9);
      const cEnd = Math.max(cStart + 1, Math.floor(((col + 1) * FRAME_SIZE) / 9));
      let acc = 0;
      let count = 0;
      for (let rr = r0; rr <= r1; rr++) {
        for (let cc = cStart; cc < cEnd; cc++) {
          acc += luma[rr * FRAME_SIZE + cc];
          count++;
        }
      }
      grid[row * 9 + col] = acc / count;
    }
  }

  let hi = 0;
  let lo = 0;
  let bitIndex = 0;
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      const bit = grid[row * 9 + col] > grid[row * 9 + col + 1] ? 1 : 0;
      if (bit) {
        if (bitIndex < 32) hi = (hi | (1 << (31 - bitIndex))) >>> 0;
        else lo = (lo | (1 << (63 - bitIndex))) >>> 0;
      }
      bitIndex++;
    }
  }

  const hash = hi.toString(16).padStart(8, '0') + lo.toString(16).padStart(8, '0');
  return { hash, histogram, flat, lumaStd };
}

/**
 * 合并同一视频多帧的特征，优先过滤掉黑屏/纯色帧。
 */
export function mergeFrameFeatures(frames = []) {
  if (!Array.isArray(frames) || frames.length === 0) {
    return { hashes: [], histogram: new Array(64).fill(0), flat: true };
  }
  const valid = frames.filter(f => f && !f.flat && typeof f.hash === 'string');
  if (valid.length === 0) {
    const first = frames[0];
    return {
      hashes: first?.hash ? [first.hash] : [],
      histogram: Array.isArray(first?.histogram) && first.histogram.length === 64 ? [...first.histogram] : new Array(64).fill(0),
      flat: true
    };
  }

  const hashes = [...new Set(valid.map(f => f.hash))];
  const acc = new Array(64).fill(0);
  for (const frame of valid) {
    for (let i = 0; i < 64; i++) acc[i] += Number(frame.histogram?.[i]) || 0;
  }
  const total = acc.reduce((a, b) => a + b, 0) || 1;
  const histogram = acc.map(v => Math.round((v / total) * 256));
  const roundedTotal = histogram.reduce((a, b) => a + b, 0);
  if (roundedTotal > 0 && roundedTotal !== 256) {
    let maxIdx = 0;
    for (let i = 1; i < 64; i++) if (histogram[i] > histogram[maxIdx]) maxIdx = i;
    histogram[maxIdx] = Math.max(0, histogram[maxIdx] + (256 - roundedTotal));
  }
  return { hashes, histogram, flat: false };
}

/**
 * 计算两个 16 字符十六进制 dHash 的汉明距离（0..64）。
 */
export function hammingDistanceHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== 16 || b.length !== 16) return 64;
  const hiA = Number.parseInt(a.slice(0, 8), 16);
  const loA = Number.parseInt(a.slice(8, 16), 16);
  const hiB = Number.parseInt(b.slice(0, 8), 16);
  const loB = Number.parseInt(b.slice(8, 16), 16);
  if (!Number.isFinite(hiA) || !Number.isFinite(loA) || !Number.isFinite(hiB) || !Number.isFinite(loB)) return 64;
  return popcount32((hiA ^ hiB) >>> 0) + popcount32((loA ^ loB) >>> 0);
}

/**
 * 计算两个 64-bin 直方图的交集相似度（0..1）。
 */
export function histogramIntersection(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== 64 || b.length !== 64) return 0;
  let sum = 0;
  for (let i = 0; i < 64; i++) {
    const va = Number(a[i]) || 0;
    const vb = Number(b[i]) || 0;
    sum += va < vb ? va : vb;
  }
  return Math.max(0, Math.min(1, sum / 256));
}

function orientationOf(item) {
  const w = Number(item?.width);
  const h = Number(item?.height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null;
  return h > w ? 'portrait' : 'landscape';
}

export function compareFingerprints(a, b, preset = 'standard') {
  if (!a || !b || a.flat || b.flat || !Array.isArray(a.hashes) || !Array.isArray(b.hashes) || !a.hashes.length || !b.hashes.length) {
    return { matched: false, score: 0, minDist: 64, histSim: 0, reason: '' };
  }

  let minDist = 64;
  for (const ha of a.hashes) {
    for (const hb of b.hashes) {
      const dist = hammingDistanceHex(ha, hb);
      if (dist < minDist) minDist = dist;
    }
  }
  const histSim = histogramIntersection(a.histogram, b.histogram);
  const oa = orientationOf(a);
  const ob = orientationOf(b);
  const sameOrientation = !oa || !ob || oa === ob;

  let matched = false;
  if (preset === 'strict') {
    matched = minDist <= 10 || (minDist <= 14 && histSim >= 0.86 && sameOrientation);
  } else if (preset === 'loose') {
    matched = minDist <= 16 || (minDist <= 22 && histSim >= 0.72 && sameOrientation) || (histSim >= 0.84 && sameOrientation);
  } else {
    matched = minDist <= 13 || (minDist <= 18 && histSim >= 0.78 && sameOrientation) || (histSim >= 0.90 && minDist <= 24 && sameOrientation);
  }

  const score = Math.round(Math.max(0, Math.min(1, (1 - minDist / 64) * 0.65 + histSim * 0.35)) * 100);
  const reason = minDist <= 10 ? '画面高度相似' : minDist <= 16 ? '构图与场景相近' : '色调与环境相近';
  return { matched, score, minDist, histSim, reason };
}

function isNearSquare(item) {
  const w = Number(item?.width);
  const h = Number(item?.height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return false;
  return Math.abs(w - h) / Math.max(w, h) < 0.15;
}

/**
 * 上传时用于识别「文件内容重编码/裁边/转码但时长与画面高度一致」的疑似重复候选。
 */
export function compareDuplicateCandidates(a, b) {
  const empty = { matched: false, confidence: null, score: 0, avgDist: 64, minDist: 64, histSim: 0, durDiff: null };
  if (!a || !b || a.flat || b.flat || !Array.isArray(a.hashes) || !Array.isArray(b.hashes) || !a.hashes.length || !b.hashes.length) {
    return empty;
  }

  const oa = orientationOf(a);
  const ob = orientationOf(b);
  if (oa && ob && oa !== ob && !isNearSquare(a) && !isNearSquare(b)) {
    return empty;
  }

  const da = Number(a.duration) || 0;
  const db = Number(b.duration) || 0;
  const bothHaveDur = da > 0 && db > 0;
  const durDiff = bothHaveDur ? Math.abs(da - db) : null;
  if (bothHaveDur) {
    const maxDur = Math.max(da, db);
    if (!(durDiff <= 2.5 || durDiff / maxDur <= 0.05)) {
      return { ...empty, durDiff };
    }
  }

  let minDist = 64;
  let sumAB = 0;
  for (const ha of a.hashes) {
    let best = 64;
    for (const hb of b.hashes) {
      const dist = hammingDistanceHex(ha, hb);
      if (dist < best) best = dist;
      if (dist < minDist) minDist = dist;
    }
    sumAB += best;
  }
  let sumBA = 0;
  for (const hb of b.hashes) {
    let best = 64;
    for (const ha of a.hashes) {
      const dist = hammingDistanceHex(hb, ha);
      if (dist < best) best = dist;
    }
    sumBA += best;
  }
  const avgDist = Math.max(sumAB / a.hashes.length, sumBA / b.hashes.length);
  const histSim = histogramIntersection(a.histogram, b.histogram);

  const multiFrame = a.hashes.length >= 2 && b.hashes.length >= 2;
  let confidence = null;
  if (bothHaveDur) {
    if ((multiFrame && avgDist <= 6 && histSim >= 0.88) || (!multiFrame && minDist <= 4 && histSim >= 0.92)) {
      confidence = 'high';
    } else if ((multiFrame && avgDist <= 9 && minDist <= 6 && histSim >= 0.84) || (!multiFrame && minDist <= 6 && histSim >= 0.88)) {
      confidence = 'medium';
    }
  } else if (multiFrame && avgDist <= 5 && histSim >= 0.90) {
    confidence = 'medium';
  }

  const matched = confidence !== null;
  const score = Math.round(Math.max(0, Math.min(1, (1 - avgDist / 64) * 0.7 + histSim * 0.3)) * 100);
  return { matched, confidence, score, avgDist, minDist, histSim, durDiff };
}

/**
 * 基于度数贪心种子法对已索引视频做确定性聚类，防止链式漂移。
 */
export function clusterVideos(items = [], preset = 'standard') {
  const n = items.length;
  if (n < 2) return { clusters: [], clusteredCount: 0, unclusteredCount: n };

  const neighbors = Array.from({ length: n }, () => []);
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const cmp = compareFingerprints(items[i], items[j], preset);
      if (!cmp.matched) continue;
      neighbors[i].push({ index: j, score: cmp.score, reason: cmp.reason });
      neighbors[j].push({ index: i, score: cmp.score, reason: cmp.reason });
    }
  }

  const order = Array.from({ length: n }, (_, i) => i).sort((ia, ib) => {
    const da = neighbors[ia].length;
    const db = neighbors[ib].length;
    if (db !== da) return db - da;
    const avgA = da ? neighbors[ia].reduce((s, e) => s + e.score, 0) / da : 0;
    const avgB = db ? neighbors[ib].reduce((s, e) => s + e.score, 0) / db : 0;
    if (avgB !== avgA) return avgB - avgA;
    return ia - ib;
  });

  const assigned = new Uint8Array(n);
  const clusters = [];
  let clusteredCount = 0;

  for (const seedIdx of order) {
    if (assigned[seedIdx] || neighbors[seedIdx].length === 0) continue;
    const candidates = neighbors[seedIdx].filter(edge => !assigned[edge.index]);
    if (candidates.length === 0) continue;

    assigned[seedIdx] = 1;
    const members = [{
      item: items[seedIdx],
      index: seedIdx,
      similarity: 100,
      reason: '代表样本',
      isSeed: true
    }];

    candidates.sort((a, b) => b.score - a.score || a.index - b.index);
    for (const edge of candidates) {
      assigned[edge.index] = 1;
      members.push({
        item: items[edge.index],
        index: edge.index,
        similarity: edge.score,
        reason: edge.reason,
        isSeed: false
      });
    }

    const avgScore = Math.round(
      candidates.reduce((s, e) => s + e.score, 0) / candidates.length
    );
    clusteredCount += members.length;
    clusters.push({
      id: `cluster-${clusters.length + 1}`,
      seedId: items[seedIdx].id,
      count: members.length,
      avgScore,
      members
    });
  }

  clusters.sort((a, b) => b.count - a.count || b.avgScore - a.avgScore);
  clusters.forEach((c, i) => { c.id = `cluster-${i + 1}`; });

  return {
    clusters,
    clusteredCount,
    unclusteredCount: n - clusteredCount
  };
}

/**
 * 将视觉相似的视频尽量排在一起，方便在极速分拣时连续处理同系列视频。
 */
export function orderBySimilarity(items = [], preset = 'loose') {
  if (!Array.isArray(items) || items.length <= 1) return [...(items || [])];
  const indexed = [];
  const unindexed = [];
  for (const item of items) {
    if (item && !item.flat && Array.isArray(item.hashes) && item.hashes.length > 0) {
      indexed.push(item);
    } else {
      unindexed.push(item);
    }
  }
  if (indexed.length <= 1) return [...indexed, ...unindexed];

  const { clusters } = clusterVideos(indexed, preset);
  const used = new Set();
  const ordered = [];

  for (const cluster of clusters) {
    for (const m of cluster.members) {
      if (!used.has(m.item.id)) {
        used.add(m.item.id);
        ordered.push(m.item);
      }
    }
  }

  const remaining = indexed.filter(item => !used.has(item.id));
  if (remaining.length > 0) {
    const remUsed = new Uint8Array(remaining.length);
    let currentIdx = 0;
    remUsed[0] = 1;
    ordered.push(remaining[0]);
    for (let step = 1; step < remaining.length; step++) {
      let bestIdx = -1;
      let bestScore = -1;
      for (let j = 0; j < remaining.length; j++) {
        if (remUsed[j]) continue;
        const cmp = compareFingerprints(remaining[currentIdx], remaining[j], preset);
        if (cmp.score > bestScore) {
          bestScore = cmp.score;
          bestIdx = j;
        }
      }
      if (bestIdx < 0) break;
      remUsed[bestIdx] = 1;
      ordered.push(remaining[bestIdx]);
      currentIdx = bestIdx;
    }
  }

  return [...ordered, ...unindexed];
}

export function duplicatePairKey(a, b) {
  const sa = String(a), sb = String(b);
  return sa < sb ? `${sa}:${sb}` : `${sb}:${sa}`;
}

export function compareContentDuplicate(a, b, sensitivity = 'standard') {
  const base = compareDuplicateCandidates(a, b);
  if (sensitivity === 'high') {
    return base.confidence === 'high' ? base : { ...base, matched: false, confidence: null };
  }
  if (sensitivity !== 'loose' || base.matched) return base;
  const empty = { matched: false, confidence: null, score: 0, avgDist: 64, minDist: 64, histSim: 0, durDiff: null };
  if (!a || !b || a.flat || b.flat || !Array.isArray(a.hashes) || !Array.isArray(b.hashes) || !a.hashes.length || !b.hashes.length) {
    return empty;
  }
  const oa = orientationOf(a);
  const ob = orientationOf(b);
  if (oa && ob && oa !== ob && !isNearSquare(a) && !isNearSquare(b)) return empty;

  const da = Number(a.duration) || 0;
  const db = Number(b.duration) || 0;
  const bothHaveDur = da > 0 && db > 0;
  const durDiff = bothHaveDur ? Math.abs(da - db) : null;
  if (bothHaveDur) {
    const maxDur = Math.max(da, db);
    if (!(durDiff <= 5 || durDiff / maxDur <= 0.12)) return { ...empty, durDiff };
  }

  let minDist = 64, sumAB = 0, sumBA = 0;
  for (const ha of a.hashes) {
    let best = 64;
    for (const hb of b.hashes) {
      const dist = hammingDistanceHex(ha, hb);
      if (dist < best) best = dist;
      if (dist < minDist) minDist = dist;
    }
    sumAB += best;
  }
  for (const hb of b.hashes) {
    let best = 64;
    for (const ha of a.hashes) {
      const dist = hammingDistanceHex(hb, ha);
      if (dist < best) best = dist;
    }
    sumBA += best;
  }
  const avgDist = Math.max(sumAB / a.hashes.length, sumBA / b.hashes.length);
  const histSim = histogramIntersection(a.histogram, b.histogram);
  const multiFrame = a.hashes.length >= 2 && b.hashes.length >= 2;
  const matched = multiFrame
    ? (avgDist <= 12 && minDist <= 8 && histSim >= 0.80)
    : (minDist <= 8 && histSim >= 0.85);
  const score = Math.round(Math.max(0, Math.min(1, (1 - avgDist / 64) * 0.7 + histSim * 0.3)) * 100);
  return { matched, confidence: matched ? 'loose' : null, score, avgDist, minDist, histSim, durDiff };
}

export function clusterDuplicates(items = [], { sensitivity = 'standard', dismissedPairs = new Set() } = {}) {
  const n = items.length;
  if (n < 2) return { groups: [], duplicateVideoCount: 0, reclaimableBytes: 0 };

  const neighbors = Array.from({ length: n }, () => []);
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (dismissedPairs?.has?.(duplicatePairKey(items[i].id, items[j].id))) continue;
      const cmp = compareContentDuplicate(items[i], items[j], sensitivity);
      if (!cmp.matched) continue;
      neighbors[i].push({ index: j, score: cmp.score, confidence: cmp.confidence });
      neighbors[j].push({ index: i, score: cmp.score, confidence: cmp.confidence });
    }
  }

  const order = Array.from({ length: n }, (_, i) => i).sort((ia, ib) => {
    const da = neighbors[ia].length, db = neighbors[ib].length;
    if (db !== da) return db - da;
    const avgA = da ? neighbors[ia].reduce((s, e) => s + e.score, 0) / da : 0;
    const avgB = db ? neighbors[ib].reduce((s, e) => s + e.score, 0) / db : 0;
    return avgB !== avgA ? avgB - avgA : ia - ib;
  });

  const confRank = { high: 3, medium: 2, loose: 1 };
  const assigned = new Uint8Array(n);
  const groups = [];
  let duplicateVideoCount = 0;
  let totalReclaimable = 0;

  for (const seedIdx of order) {
    if (assigned[seedIdx] || neighbors[seedIdx].length === 0) continue;
    const edges = neighbors[seedIdx].filter(e => !assigned[e.index]);
    if (!edges.length) continue;

    assigned[seedIdx] = 1;
    const rawMembers = [{ item: items[seedIdx], score: 100, confidence: edges[0].confidence }];
    for (const e of edges) {
      assigned[e.index] = 1;
      rawMembers.push({ item: items[e.index], score: e.score, confidence: e.confidence });
    }
    rawMembers.sort((a, b) =>
      ((Number(b.item.width) || 0) * (Number(b.item.height) || 0)) - ((Number(a.item.width) || 0) * (Number(a.item.height) || 0))
      || (Number(b.item.size) || 0) - (Number(a.item.size) || 0)
      || (b.item.favorite ? 1 : 0) - (a.item.favorite ? 1 : 0)
      || (Number(a.item.createdAt) || 0) - (Number(b.item.createdAt) || 0)
    );

    const members = rawMembers.map((m, idx) => ({
      item: m.item,
      similarity: m.score,
      confidence: m.confidence,
      recommendedKeep: idx === 0
    }));
    const reclaimableBytes = members.slice(1).reduce((s, m) => s + (Number(m.item.size) || 0), 0);
    const maxScore = Math.max(...edges.map(e => e.score));
    let groupConf = 'loose';
    for (const e of edges) if ((confRank[e.confidence] || 0) > (confRank[groupConf] || 0)) groupConf = e.confidence;

    duplicateVideoCount += members.length;
    totalReclaimable += reclaimableBytes;
    groups.push({ id: `dup-${items[seedIdx].id}`, count: members.length, maxScore, confidence: groupConf, reclaimableBytes, members });
  }

  groups.sort((a, b) => (confRank[b.confidence] || 0) - (confRank[a.confidence] || 0) || b.maxScore - a.maxScore || b.reclaimableBytes - a.reclaimableBytes);
  return { groups, duplicateVideoCount, reclaimableBytes: totalReclaimable };
}

// 映库 · 视频体积只读审计
//
// 用途：找出 data/videos 里的重复文件（按内容 sha256），并给出体积排行，
//       用来判断「先去重」还是「直接转码压缩」。
//
// 安全约定：
//   - 只读取文件内容用于计算哈希，不解析媒体、不复制、不改名、不删除。
//   - 不读取、不修改 library.sqlite。
//   - 不做任何判断，只输出事实，由人决定后续动作。
//
// 用法：
//   node scripts/audit-videos.mjs
//   node scripts/audit-videos.mjs --data D:\path\to\data --out D:\path\to\report
import { createHash } from 'node:crypto';
import { createReadStream, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { human } from './lib/common.mjs';

function parseArgs(argv) {
  const options = { data: 'data', out: '.' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--data') options.data = argv[++i];
    else if (argv[i] === '--out') options.out = argv[++i];
  }
  return options;
}

const options = parseArgs(process.argv.slice(2));
const root = resolve(options.data);
const videosDir = join(root, 'videos');

function sha256(path) {
  return new Promise((resolve_, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(path, { highWaterMark: 4 * 1024 * 1024 });
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve_(hash.digest('hex')));
  });
}

let names;
try {
  names = readdirSync(videosDir, { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => entry.name);
} catch (error) {
  console.error(`无法读取 ${videosDir}：${error.message}`);
  process.exit(1);
}

console.log(`开始审计 ${videosDir}`);
console.log(`共 ${names.length} 个文件。只计算哈希与大小，不修改任何文件。\n`);

const records = [];
const failures = [];
let done = 0;
const startedAt = Date.now();

for (const name of names) {
  const path = join(videosDir, name);
  try {
    const stat = statSync(path);
    if (stat.size === 0) {
      records.push({ id: name, size: 0, mtimeMs: stat.mtimeMs, hash: null, empty: true });
      continue;
    }
    const hash = await sha256(path);
    records.push({ id: name, size: stat.size, mtimeMs: stat.mtimeMs, hash });
  } catch (error) {
    failures.push({ id: name, message: error.message });
  } finally {
    done += 1;
    if (done % 25 === 0 || done === names.length) {
      const elapsed = (Date.now() - startedAt) / 1000;
      const rate = done / Math.max(elapsed, 0.001);
      process.stdout.write(`  已处理 ${done}/${names.length}（${rate.toFixed(1)} 个/秒）\n`);
    }
  }
}

// ---- 汇总：只统计事实，不做删除建议 ----
const byHash = new Map();
for (const record of records) {
  if (!record.hash) continue;
  if (!byHash.has(record.hash)) byHash.set(record.hash, []);
  byHash.get(record.hash).push(record);
}

const duplicateGroups = [...byHash.values()]
  .filter(group => group.length > 1)
  .map(group => {
    const sorted = [...group].sort((a, b) => a.mtimeMs - b.mtimeMs);
    return {
      hash: sorted[0].hash,
      count: group.length,
      singleSize: sorted[0].size,
      totalSize: sorted[0].size * group.length,
      reclaimable: sorted[0].size * (group.length - 1),
      files: sorted.map(r => ({ id: r.id, size: r.size, mtimeMs: r.mtimeMs }))
    };
  })
  .sort((a, b) => b.reclaimable - a.reclaimable);

const totalBytes = records.reduce((sum, r) => sum + r.size, 0);
const reclaimableBytes = duplicateGroups.reduce((sum, g) => sum + g.reclaimable, 0);
const emptyFiles = records.filter(r => r.empty);
const ranking = [...records].sort((a, b) => b.size - a.size).slice(0, 30);

const report = {
  generatedAt: new Date().toISOString(),
  videosDir,
  fileCount: records.length,
  totalBytes,
  totalHuman: human(totalBytes),
  duplicate: {
    groupCount: duplicateGroups.length,
    fileCount: duplicateGroups.reduce((n, g) => n + g.count, 0),
    reclaimableBytes,
    reclaimableHuman: human(reclaimableBytes),
    groups: duplicateGroups
  },
  emptyFiles: emptyFiles.map(r => r.id),
  largest: ranking.map(r => ({ id: r.id, size: r.size, sizeHuman: human(r.size) })),
  failures
};

writeFileSync(join(resolve(options.out), 'audit-report.json'), JSON.stringify(report, null, 2), 'utf8');

// ---- 控制台只打印汇总与匿名排行，不打印标题类信息 ----
console.log('\n===== 汇总 =====');
console.log(`文件数        ${records.length}`);
console.log(`总体积        ${human(totalBytes)}`);
console.log(`重复组数      ${duplicateGroups.length}`);
console.log(`可回收        ${human(reclaimableBytes)}`);
console.log(`空文件        ${emptyFiles.length}`);
console.log(`读取失败      ${failures.length}`);

if (duplicateGroups.length) {
  console.log('\n===== 重复组（按可回收空间排序）=====');
  for (const group of duplicateGroups.slice(0, 20)) {
    console.log(`  ${human(group.reclaimable)} 可回收 · ${group.count} 份 × ${human(group.singleSize)}`);
    for (const file of group.files) {
      console.log(`      ${file.id}  ${new Date(file.mtimeMs).toISOString().slice(0, 10)}`);
    }
  }
  if (duplicateGroups.length > 20) console.log(`  …其余 ${duplicateGroups.length - 20} 组见报告文件`);
} else {
  console.log('\n没有发现内容完全相同的视频文件。');
}

console.log('\n===== 体积排行前 10 =====');
for (const item of ranking.slice(0, 10)) console.log(`  ${human(item.size).padStart(10)}  ${item.id}`);

if (failures.length) {
  console.log('\n===== 读取失败 =====');
  for (const failure of failures) console.log(`  ${failure.id}: ${failure.message}`);
}

console.log(`\n完整报告：${join(resolve(options.out), 'audit-report.json')}`);

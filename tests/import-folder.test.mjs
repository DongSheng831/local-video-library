import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../src/store.mjs';
import { runFolderImport } from '../scripts/import-folder.mjs';

test('import-folder.mjs 支持预演、按目录分组打标签去重导入，以及锁定保护', async t => {
  const root = mkdtempSync(join(tmpdir(), 'import-folder-'));
  const sourceDir = join(root, 'source');
  const dataDirA = join(root, 'data-first');
  const dataDirB = join(root, 'data-leaf');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(join(sourceDir, '旅游', '2025'), { recursive: true });
  mkdirSync(join(sourceDir, '学习'), { recursive: true });
  writeFileSync(join(sourceDir, '旅游', '2025', 'a.mp4'), 'same-video-bytes-001');
  writeFileSync(join(sourceDir, '旅游', '2025', 'a_dup.mp4'), 'same-video-bytes-001');
  writeFileSync(join(sourceDir, '学习', 'b.mp4'), 'different-video-bytes-002');
  writeFileSync(join(sourceDir, 'notes.txt'), 'not a video');

  // 预演不创建目标目录和数据库
  const dryRun = await runFolderImport({ source: sourceDir, data: dataDirA, mode: 'first', apply: false });
  assert.equal(dryRun.totalFound, 3);
  assert.equal(dryRun.skippedNonVideo, 1);
  assert.deepEqual(dryRun.plannedGroups.sort(), ['学习', '旅游']);
  assert.equal(existsSync(join(dataDirA, 'library.sqlite')), false);

  // --apply --mode first：一级目录作分组，子目录作标签，相同字节自动去重
  const applied = await runFolderImport({ source: sourceDir, data: dataDirA, mode: 'first', apply: true });
  assert.equal(applied.imported, 2);
  assert.equal(applied.duplicates, 1);
  assert.equal(applied.failed, 0);

  const storeA = openStore(dataDirA);
  try {
    const groups = storeA.groups();
    const travel = groups.find(g => g.name === '旅游');
    const study = groups.find(g => g.name === '学习');
    assert.ok(travel);
    assert.ok(study);
    const travelItems = storeA.list({ group: travel.id }).items;
    assert.equal(travelItems.length, 1);
    assert.deepEqual(travelItems[0].tags, ['2025']);
    assert.equal(storeA.list({ group: study.id }).items.length, 1);
  } finally {
    storeA.close();
  }

  // --mode leaf：最深目录作分组，上层目录作标签
  const leafRes = await runFolderImport({ source: sourceDir, data: dataDirB, mode: 'leaf', apply: true });
  assert.equal(leafRes.imported, 2);
  const storeB = openStore(dataDirB);
  try {
    const g2025 = storeB.groups().find(g => g.name === '2025');
    assert.ok(g2025);
    const items = storeB.list({ group: g2025.id }).items;
    assert.equal(items.length, 1);
    assert.deepEqual(items[0].tags, ['旅游']);
  } finally {
    storeB.close();
  }

  // 存在 service.lock 时拒绝写入，避免与运行中的服务冲突
  writeFileSync(join(dataDirA, 'service.lock'), '12345');
  await assert.rejects(
    () => runFolderImport({ source: sourceDir, data: dataDirA, mode: 'first', apply: true }),
    /service\.lock/
  );
});

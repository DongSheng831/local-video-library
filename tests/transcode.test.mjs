import test from 'node:test';
import assert from 'node:assert/strict';
import { durationMatches } from '../scripts/lib/transcode.mjs';

test('转码时长误差最多半秒，长视频也不放宽', () => {
  assert.equal(durationMatches(3600, 3599.5), true);
  assert.equal(durationMatches(3600, 3599), false);
  assert.equal(durationMatches(100, 99.49), false);
  assert.equal(durationMatches(0, 0), false);
  assert.equal(durationMatches(NaN, 100), false);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { pickPrimaryAddress, describeAddressChange } from '../src/lan-address.mjs';

test('pickPrimaryAddress 取排序后的第一个地址', () => {
  assert.equal(pickPrimaryAddress([{ address: '192.168.0.129', name: 'WLAN' }]), '192.168.0.129');
  assert.equal(pickPrimaryAddress(['10.0.0.5']), '10.0.0.5');
});

test('pickPrimaryAddress 对空输入返回 null', () => {
  assert.equal(pickPrimaryAddress([]), null);
  assert.equal(pickPrimaryAddress(null), null);
  assert.equal(pickPrimaryAddress(undefined), null);
  assert.equal(pickPrimaryAddress([{ address: '' }]), null);
});

test('地址未变化时不提示', () => {
  assert.deepEqual(describeAddressChange({ address: '192.168.0.129' }, '192.168.0.129', 47821), []);
});

test('地址变化时同时给出新旧地址和更新书签的建议', () => {
  const lines = describeAddressChange({ address: '192.168.0.3', port: 47821 }, '192.168.0.129', 47821);
  assert.ok(lines.length >= 2);
  assert.match(lines[0], /192\.168\.0\.3/);
  assert.match(lines[0], /192\.168\.0\.129/);
  assert.ok(lines.some(line => line.includes('书签')));
});

test('没有历史记录或当前地址缺失时不提示', () => {
  assert.deepEqual(describeAddressChange(null, '192.168.0.129', 47821), []);
  assert.deepEqual(describeAddressChange({ address: '192.168.0.3' }, null, 47821), []);
  assert.deepEqual(describeAddressChange({}, '192.168.0.129', 47821), []);
});

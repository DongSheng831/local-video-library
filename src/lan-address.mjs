// 局域网地址相关的纯函数。与 IO 分离，便于单元测试。

// 从 lanAddresses() 排好序的列表里取手机最可能访问到的那个地址。
export function pickPrimaryAddress(list) {
  if (!Array.isArray(list) || list.length === 0) return null;
  const first = list[0];
  if (typeof first === 'string') return first || null;
  return first?.address || null;
}

// 上次记录的地址与本次不同时，给出可直接打印的提示行。
// 没有历史记录、当前地址缺失、或两者相同时返回空数组。
export function describeAddressChange(previous, current, port) {
  const oldAddress = typeof previous === 'string' ? previous : previous?.address;
  if (!oldAddress || !current || oldAddress === current) return [];
  const oldPort = (typeof previous === 'object' && previous?.port) || port;
  return [
    `⚠ 局域网地址已变化：之前是 http://${oldAddress}:${oldPort}，现在是 http://${current}:${port}`,
    '手机上的旧书签会打不开，请改用上面的新地址，或在手机浏览器里更新书签。',
    '想固定地址：登录路由器，把这台电脑设为 DHCP 静态分配（地址保留）。',
  ];
}

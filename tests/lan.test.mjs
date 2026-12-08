import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.mjs';

// 模拟「手机通过局域网地址访问」：Host 头用本机的一个网卡地址而不是 127.0.0.1
import { networkInterfaces } from 'node:os';
function lanHost() {
  for (const list of Object.values(networkInterfaces())) {
    for (const item of list || []) if (item.family === 'IPv4' && !item.internal) return item.address;
  }
  return null;
}

const LAN = lanHost();

async function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'video-lan-'));
  // 真实场景：绑定 0.0.0.0，手机通过局域网 IP 访问
  const app = createApp({ dataDir: dir, port: 0, host: '0.0.0.0', lan: true, lanPassword: 'test-pass-1234', ...options });
  await app.start();
  t.after(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }); });
  const real = `http://${LAN || '127.0.0.1'}:${app.boundPort}`;
  return { dir, app, base: real };
}

const get = (base, path, headers = {}) => fetch(base + path, { headers, redirect: 'manual' });

test('局域网未登录：首页给登录页，接口一律 401', { skip: !LAN && '没有可用的局域网地址' }, async t => {
  const f = await fixture(t);

  const home = await get(f.base, '/');
  assert.equal(home.status, 200);
  const html = await home.text();
  assert.match(html, /访问密码/, '应该给出登录页而不是应用');
  assert.doesNotMatch(html, /id="video-grid"/, '登录前不应泄露应用页面');
  assert.equal(home.headers.get('set-cookie'), null, '未登录不应下发会话 cookie');

  // 常见的后门：/api/session 不能把写入 token 交出去
  assert.equal((await get(f.base, '/api/session')).status, 401);
  assert.equal((await get(f.base, '/api/videos')).status, 401);
  assert.equal((await get(f.base, '/api/library')).status, 401);
  assert.equal((await get(f.base, '/app.js')).status, 401, '未登录不应拿到应用脚本');
  assert.equal((await get(f.base, '/media/anything')).status, 401, '媒体文件也必须登录');
  assert.equal((await get(f.base, '/covers/anything')).status, 401);
});

test('局域网登录：密码错误被拒，正确后拿到会话并能访问', { skip: !LAN && '没有可用的局域网地址' }, async t => {
  const f = await fixture(t);

  const wrong = await fetch(`${f.base}/login`, {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'password=nope'
  });
  assert.equal(wrong.status, 401);
  assert.match(await wrong.text(), /密码不正确/);

  const ok = await fetch(`${f.base}/login`, {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'password=test-pass-1234'
  });
  assert.equal(ok.status, 303);
  const cookie = ok.headers.get('set-cookie').split(';')[0];
  assert.match(cookie, /^library_device=/);
  assert.match(ok.headers.get('set-cookie'), /HttpOnly/);
  assert.match(ok.headers.get('set-cookie'), /SameSite=Strict/);

  // 带会话：首页给应用，接口可用
  const home = await get(f.base, '/', { cookie });
  assert.equal(home.status, 200);
  assert.match(await home.text(), /id="video-grid"/, '登录后应拿到应用页面');

  const session = await get(f.base, '/api/session', { cookie });
  assert.equal(session.status, 200);
  const { token } = await session.json();
  assert.match(token, /^[0-9a-f]{64}$/, '登录后才给出写入 token');

  // 写入仍需同源 + token
  const badOrigin = await fetch(`${f.base}/api/groups`, {
    method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-library-token': token, origin: 'https://evil.example' },
    body: JSON.stringify({ name: 'x' })
  });
  assert.equal(badOrigin.status, 403, '跨源写入必须拒绝');

  const goodWrite = await fetch(`${f.base}/api/groups`, {
    method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-library-token': token, origin: f.base },
    body: JSON.stringify({ name: '局域网分组' })
  });
  assert.equal(goodWrite.status, 201, '同源且带 token 的写入应成功');
});

test('手机通过局域网地址上传视频：元数据写入与二进制 PUT 都要通过', { skip: !LAN && '没有可用的局域网地址' }, async t => {
  const f = await fixture(t);
  const login = await fetch(`${f.base}/login`, {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'password=test-pass-1234'
  });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const { token } = await (await get(f.base, '/api/session', { cookie })).json();

  // 第一步：与 public/upload.js 一致，POST 元数据（JSON + token + 同源）
  const bytes = Buffer.from('fake video bytes for lan upload');
  const created = await fetch(`${f.base}/api/videos`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-library-token': token, origin: f.base },
    body: JSON.stringify({ originalName: '手机上传.mp4', expectedSize: bytes.length, title: '手机上传' })
  });
  assert.equal(created.status, 201, '局域网下 POST 元数据应成功');
  const { id } = await created.json();

  // 第二步：与 public/upload.js 的 binaryUpload 一致，PUT 原始字节
  const put = await fetch(`${f.base}/api/videos/${id}/file`, {
    method: 'PUT',
    headers: { cookie, 'x-library-token': token, origin: f.base, 'content-type': 'application/octet-stream' },
    body: bytes
  });
  assert.equal(put.status, 200, '局域网下二进制 PUT 应成功');
  const done = await put.json();
  assert.equal(done.state, 'ready', '上传后状态应为 ready');
  assert.equal(done.size, bytes.length, '落盘大小应与上传一致');

  // 第三步：上传结果要能读回，且列表里能看到
  const list = await (await get(f.base, '/api/videos', { cookie })).json();
  assert.ok(list.items.some(v => v.id === id), '新上传的视频应出现在列表里');
});

test('每个设备一个随机会话，退出后失效', { skip: !LAN && '没有可用的局域网地址' }, async t => {
  const f = await fixture(t);
  const login = async () => {
    const res = await fetch(`${f.base}/login`, {
      method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'password=test-pass-1234'
    });
    return res.headers.get('set-cookie').split(';')[0];
  };
  const a = await login(), b = await login();
  assert.notEqual(a, b, '两次登录应得到不同的会话');

  const tokenA = (await (await get(f.base, '/api/session', { cookie: a })).json()).token;
  const tokenB = (await (await get(f.base, '/api/session', { cookie: b })).json()).token;
  assert.notEqual(tokenA, tokenB, '写入 token 应当是逐会话的');

  // 退出 A 只影响 A
  const out = await fetch(`${f.base}/logout`, { method: 'POST', redirect: 'manual', headers: { cookie: a, origin: f.base } });
  assert.equal(out.status, 303);
  assert.equal((await get(f.base, '/api/session', { cookie: a })).status, 401, '退出的会话应失效');
  assert.equal((await get(f.base, '/api/session', { cookie: b })).status, 200, '另一个设备不受影响');
});

test('密码大小写与首尾空格都不影响登录（手机键盘容易带出）', { skip: !LAN && '没有可用的局域网地址' }, async t => {
  const f = await fixture(t);
  const attempt = async password => {
    const res = await fetch(`${f.base}/login`, {
      method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'password=' + encodeURIComponent(password)
    });
    return res.status;
  };
  // 原密码 test-pass-1234：首字母自动大写、整体大写、前后空格都应能登录
  assert.equal(await attempt('Test-pass-1234'), 303, '首字母大写应能登录');
  assert.equal(await attempt('TEST-PASS-1234'), 303, '全大写应能登录');
  assert.equal(await attempt('  test-pass-1234  '), 303, '首尾空格应被忽略');
  assert.equal(await attempt('test-pass-1235'), 401, '真的输错仍要拒绝');
});

test('重置密码会换掉密码，且必须重启服务后才生效', { skip: !LAN && '没有可用的局域网地址' }, async t => {
  const f = await fixture(t);
  const login = async password => {
    const res = await fetch(`${f.base}/login`, {
      method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'password=' + encodeURIComponent(password)
    });
    return res.headers.get('set-cookie')?.split(';')[0] || '';
  };
  assert.match(await login('test-pass-1234'), /^library_device=/, '原密码应能登录');

  // 重置密码（写盘）：新密码落盘，旧会话被清空
  const { createLanAuth } = await import('../src/lan.mjs');
  const auth = createLanAuth({ dataDir: f.dir, enabled: true });
  const result = auth.resetPassword();
  assert.equal(result.ok, true);
  assert.match(result.password, /^[a-z0-9]{12}$/, '新密码应是 12 位小写字母数字');
  const onDisk = JSON.parse(readFileSync(join(f.dir, 'lan.json'), 'utf8'));
  assert.equal(onDisk.sessions.length, 0, '重置后应清空所有设备会话');
  assert.doesNotMatch(readFileSync(join(f.dir, 'lan.json'), 'utf8'), new RegExp(result.password), '新密码也不能以明文落盘');

  // 换个进程（重新构造鉴权）才会读到新密码；这正是要求「先停服务」的原因。
  // 这里直接验证「从磁盘重新加载后」的结果，避免在同一测试里再起一个服务。
  const reloaded = createLanAuth({ dataDir: f.dir, enabled: true });
  assert.equal(reloaded.login('test-pass-1234').ok, false, '重启后旧密码应失效');
  assert.equal(reloaded.login(result.password).ok, true, '重启后新密码应能登录');
  assert.equal(reloaded.login(result.password.toUpperCase()).ok, true, '新密码同样大小写不敏感');
});

test('/health 报告监听模式，供启动脚本判断要不要重启', { skip: !LAN && '没有可用的局域网地址' }, async t => {
  const f = await fixture(t);
  const lanHealth = await (await fetch(`${f.base}/health`)).json();
  assert.equal(lanHealth.lan, true, '局域网模式应在 health 里报告 lan=true');
  assert.equal(lanHealth.app, 'local-video-library');

  // 仅本机模式：同一个端口不应报告局域网
  const dir = mkdtempSync(join(tmpdir(), 'video-local-'));
  const local = createApp({ dataDir: dir, port: 0, host: '127.0.0.1' });
  await local.start();
  t.after(async () => { await local.close(); rmSync(dir, { recursive: true, force: true }); });
  const localHealth = await (await fetch(`${local.origin}/health`)).json();
  assert.equal(localHealth.lan, false, '仅本机模式应报告 lan=false');
});

test('密码只存哈希，不落明文', { skip: !LAN && '没有可用的局域网地址' }, async t => {
  const f = await fixture(t);
  const file = join(f.dir, 'lan.json');
  assert.ok(existsSync(file), '应生成 lan.json');
  const raw = readFileSync(file, 'utf8');
  assert.doesNotMatch(raw, /test-pass-1234/, '文件里不能出现明文密码');
  const parsed = JSON.parse(raw);
  assert.match(parsed.password.salt, /^[0-9a-f]{32}$/);
  assert.match(parsed.password.hash, /^[0-9a-f]{128}$/);
});

test('本机访问依旧免密码（不破坏原有体验）', async t => {
  const f = await fixture(t);
  const home = await fetch(f.app.origin);
  assert.equal(home.status, 200);
  assert.match(await home.text(), /id="video-grid"/, '本机应直接拿到应用');
  const cookie = home.headers.get('set-cookie').split(';')[0];
  const session = await fetch(`${f.app.origin}/api/session`, { headers: { cookie } });
  assert.equal(session.status, 200, '本机不需要登录');
});

test('伪造 Host 头被拒绝（防 DNS 重绑定）', async t => {
  const f = await fixture(t);
  const cookie = (await fetch(f.app.origin)).headers.get('set-cookie').split(';')[0];
  const status = await new Promise((resolve, reject) => {
    import('node:http').then(({ request }) => {
      const req = request(`${f.app.origin}/api/videos`, { headers: { host: 'evil.example', cookie } }, res => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject); req.end();
    });
  });
  assert.equal(status, 403);
});

test('先启动仅本机模式不会提前消耗密码，首次切到局域网模式仍能拿到新密码', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'video-lan-first-'));
  let local = null;
  let lanApp = null;
  t.after(async () => {
    await lanApp?.close();
    await local?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // 1. 先以仅本机模式启动并关闭
  local = createApp({ dataDir: dir, port: 0, host: '127.0.0.1', lan: false });
  await local.start();
  assert.equal(local.takeLanPassword(), null, '仅本机模式不应生成局域网密码');
  assert.equal(existsSync(join(dir, 'lan.json')), false, '仅本机模式不应提前创建 lan.json');
  await local.close();
  local = null;

  // 2. 首次切换到局域网模式：必须能拿到新生成的 12 位密码并成功登录
  lanApp = createApp({ dataDir: dir, port: 0, host: '0.0.0.0', lan: true });
  await lanApp.start();

  const pw = lanApp.takeLanPassword();
  assert.match(pw || '', /^[a-z0-9]{12}$/, '首次切到局域网模式应生成并交出 12 位密码');
  assert.equal(existsSync(join(dir, 'lan.json')), true, '局域网首次启动应保存 lan.json');
  assert.doesNotMatch(readFileSync(join(dir, 'lan.json'), 'utf8'), new RegExp(pw), 'lan.json 不得出现明文密码');

  if (LAN) {
    const res = await fetch(`http://${LAN}:${lanApp.boundPort}/login`, {
      method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'password=' + encodeURIComponent(pw)
    });
    assert.equal(res.status, 303, '首次生成的密码应能正常登录');
  }
});

test('重置访问密码命令在局域网下次启动时能一次性展示新密码且 lan.json 不含明文', t => {
  const dir = mkdtempSync(join(tmpdir(), 'video-lan-reset-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const out = execFileSync(process.execPath, ['src/main.mjs', '--reset-password'], {
    env: { ...process.env, YINGKU_DATA_DIR: dir },
    encoding: 'utf8'
  });
  const matched = out.match(/\b([a-z0-9]{12})\b/);
  assert.ok(matched, '重置命令应打印 12 位新密码');
  const pw = matched[1];

  const pendingPath = join(dir, '.lan-password-once');
  assert.equal(existsSync(pendingPath), true, '应写入一次性密码交接文件');
  assert.equal(readFileSync(pendingPath, 'utf8').trim(), pw);

  const lanRaw = readFileSync(join(dir, 'lan.json'), 'utf8');
  assert.doesNotMatch(lanRaw, new RegExp(pw), 'lan.json 中不得出现明文密码');
});

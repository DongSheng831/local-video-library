import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { networkInterfaces } from 'node:os';
import { randomBytes, randomUUID } from 'node:crypto';
import { createApp } from './server.mjs';
import { acquireLock } from './instance.mjs';
import { createLanAuth } from './lan.mjs';
import { pickPrimaryAddress, describeAddressChange } from './lan-address.mjs';
import { toSvg, toTerminal } from './qrcode.mjs';

// 数据目录：默认在项目下的 data/，可用 YINGKU_DATA_DIR 覆盖（便于隔离测试或放到别的盘）
const dataDir = process.env.YINGKU_DATA_DIR
  ? fileURLToPath(new URL(`file://${process.env.YINGKU_DATA_DIR.replace(/\\/g, '/').replace(/\/?$/, '/')}`))
  : fileURLToPath(new URL('../data/', import.meta.url));

const DEFAULT_PORT = 47821;

// --lan：开启局域网访问（绑定 0.0.0.0，手机访问需要密码）
const argv = process.argv.slice(2);
const lanRequested = argv.includes('--lan');
const resetPassword = argv.includes('--reset-password');
const portArg = argv.find(a => /^--port=\d+$/.test(a));
const port = portArg ? Number(portArg.split('=')[1]) : DEFAULT_PORT;
const host = lanRequested ? '0.0.0.0' : '127.0.0.1';
const origin = `http://127.0.0.1:${port}`;
if (existsSync(join(dataDir,'.video-maintenance.json'))) {
  console.error('存在未完成的视频维护，请先运行转码工具 --recover 恢复；不要手动删除维护标记。');
  process.exit(1);
}

const pendingPasswordFile = join(dataDir, '.lan-password-once');

async function stopRunningLibraryForReset() {
  const lockFile = join(dataDir, 'service.lock');
  const runtimeFile = join(dataDir, 'runtime.json');
  const isHealthy = async () => {
    try {
      const res = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(1200) });
      if (!res.ok) return null;
      return await res.json();
    } catch { return null; }
  };

  if (!existsSync(lockFile) && !existsSync(runtimeFile)) return;
  const health = await isHealthy();
  if (!health) return;

  let runtimeInfo = null;
  try {
    if (existsSync(runtimeFile)) runtimeInfo = JSON.parse(readFileSync(runtimeFile, 'utf8'));
  } catch {}

  if (health.app !== 'local-video-library' || !runtimeInfo?.controlSecret) {
    console.error('检测到端口被占用或服务信息不完整，无法自动停止服务。');
    console.error('请先双击「停止映库.cmd」，然后再运行「重置访问密码.cmd」。');
    process.exit(1);
  }

  console.log('检测到映库正在后台运行，正在先安全停止服务...');
  try {
    const stopRes = await fetch(`${origin}/internal/stop`, {
      method: 'POST',
      headers: { 'x-local-stop-token': runtimeInfo.controlSecret },
      signal: AbortSignal.timeout(5000)
    });
    if (!stopRes.ok) throw new Error(`HTTP ${stopRes.status}`);
  } catch (error) {
    console.error(`自动停止服务失败：${error.message}`);
    console.error('请先双击「停止映库.cmd」，然后再运行「重置访问密码.cmd」。');
    process.exit(1);
  }

  for (let attempt = 0; attempt < 60; attempt++) {
    const stillAlive = (await isHealthy()) || existsSync(lockFile) || existsSync(runtimeFile);
    if (!stillAlive) return;
    await new Promise(resolve => setTimeout(resolve, 150));
  }

  console.error('停止映库超时，请先双击「停止映库.cmd」确认退出后再试。');
  process.exit(1);
}

// 只重置密码然后退出：不需要启动服务，也不占用端口
if (resetPassword) {
  await stopRunningLibraryForReset();
  mkdirSync(dataDir, { recursive: true });
  const auth = createLanAuth({ dataDir, enabled: true });
  const result = auth.resetPassword();
  // 留一份一次性交接密码，方便用户紧接着双击「启动映库-局域网.cmd」时也能看到
  writeFileSync(pendingPasswordFile, result.password, { encoding: 'utf8', mode: 0o600 });
  const list = lanAddresses();
  console.log('');
  console.log('已生成新的访问密码：');
  console.log('');
  console.log(`    ${result.password}`);
  console.log('');
  console.log('（12 位字母数字，大小写都可以；之前登录过的手机需要重新输入一次）');
  if (list.length) console.log(`手机访问地址：http://${list[0].address}:${port}`);
  console.log('接下来双击「启动映库-局域网.cmd」启动服务，手机扫码输入上面的新密码即可。');
  console.log('');
  process.exit(0);
}

// 找出手机能访问的局域网地址（优先 192.168 / 10. / 172.16-31）
function lanAddresses() {
  const found = [];
  for (const [name, list] of Object.entries(networkInterfaces())) {
    for (const item of list || []) {
      if (item.family !== 'IPv4' || item.internal) continue;
      const score = /^192\.168\./.test(item.address) ? 0
        : /^10\./.test(item.address) ? 1
        : /^172\.(1[6-9]|2\d|3[01])\./.test(item.address) ? 2 : 3;
      // Windows 上 item.name 常常是空的，用网卡名（对象的键）兜底
      found.push({ address: item.address, name: item.name || name || '', score });
    }
  }
  return found.sort((a, b) => a.score - b.score || a.address.localeCompare(b.address));
}

mkdirSync(dataDir, { recursive: true });
const lock = join(dataDir, 'service.lock'), runtime = join(dataDir, 'runtime.json');
let ownsLock = false, app, stopping = false;
function cleanup() { if (ownsLock) { rmSync(runtime, { force: true }); rmSync(lock, { force: true }); ownsLock = false; } }
async function stop() {
  if (stopping) return; stopping = true;
  await app?.close(); cleanup();
  console.log('映库已停止，数据已保存。');
}

// 上次分配的局域网地址：用来在路由器换地址后提醒用户更新手机书签。
function readLastLanAddress() {
  try {
    const parsed = JSON.parse(readFileSync(join(dataDir, 'lan-last.json'), 'utf8'));
    return parsed && typeof parsed.address === 'string' ? parsed : null;
  } catch { return null; }
}
function rememberLanAddress(address, port) {
  try {
    writeFileSync(join(dataDir, 'lan-last.json'), JSON.stringify({ address, port, seenAt: new Date().toISOString() }), 'utf8');
  } catch { /* 记不下来不影响服务 */ }
}

function printAccessInfo() {
  const shown = app.boundPort || port;
  const list = lanRequested ? lanAddresses() : [];
  let password = lanRequested ? (app.takeLanPassword?.() ?? null) : null;
  if (lanRequested && existsSync(pendingPasswordFile)) {
    try {
      const pending = readFileSync(pendingPasswordFile, 'utf8').trim();
      if (!password && pending) password = pending;
    } catch {}
    try { rmSync(pendingPasswordFile, { force: true }); } catch {}
  }
  const currentAddress = lanRequested ? pickPrimaryAddress(list) : null;
  const previousAddress = lanRequested ? readLastLanAddress() : null;
  const changeLines = lanRequested ? describeAddressChange(previousAddress, currentAddress, shown) : [];
  const lines = [];
  lines.push('');
  if (!lanRequested) {
    lines.push('访问地址：' + origin);
    lines.push('（仅本机可访问。要让手机也能看，请改用「启动映库-局域网.cmd」）');
  } else {
    lines.push('局域网已开启。手机连同一个 Wi-Fi 后，用浏览器打开：');
    if (list.length) for (const item of list) lines.push(`  http://${item.address}:${shown}    （${item.name}）`);
    else lines.push('  （没找到可用的局域网地址，请确认电脑已连上路由器）');
    // 路由器重新分配地址后手机上的旧书签会失效，主动把变化说出来。
    if (changeLines.length) { lines.push(''); for (const line of changeLines) lines.push(line); }
    lines.push('');
    lines.push(password ? `★ 首次访问密码：${password}` : '访问密码：沿用之前生成的密码（忘记可双击「重置访问密码.cmd」）');
    lines.push('第一次在手机上打开会要求输入上面的密码，之后 30 天内免输。');
    lines.push('');
    lines.push('如果 Windows 弹出防火墙提示，请选择「允许访问」（专用网络）。');
    lines.push('不需要时关掉这个窗口；要回到仅本机模式，请用「启动映库.cmd」。');
  }
  for (const line of lines) console.log(line);

  if (lanRequested && currentAddress) rememberLanAddress(currentAddress, shown);

  // 手机扫码：把当前地址画成二维码。
  // 注意：这个文件才是启动窗口里显示的内容（服务本身的输出被重定向到 service.log），
  // 所以二维码必须写进 lan-access.txt，而不是只 console.log。
  let qrLines = [];
  let qrNote = '';
  if (lanRequested && currentAddress) {
    const url = `http://${currentAddress}:${shown}`;
    try {
      // 用整块字符、每个模块两格宽：终端里模块是 16×16 像素的正方形，扫起来更稳。
      // 窗口比较窄时（放不下 58 列）退回半块渲染，省一半宽度。
      const columns = process.stdout.columns || 80;
      qrLines = toTerminal(url, { margin: 2, style: columns >= 60 ? 'block' : 'half' });
      // 终端是深色背景时二维码为反色，个别扫码器不认：同时生成白底黑块的放大版
      writeFileSync(join(dataDir, 'lan-qr.html'), qrPage(url, password), 'utf8');
      qrNote = '（扫不出来？双击文件夹里的「显示手机二维码.cmd」可打开白底高清大图）';
    } catch (error) {
      qrNote = `（生成二维码失败，不影响使用：${error.message}）`;
    }
  }

  // 供启动脚本在窗口里展示（仅局域网模式写，避免多余文件）
  // 把二维码放在上半部分，网址与密码放在二维码正下方，避免密码被 33 行高的二维码顶出黑框视野。
  try {
    if (lanRequested) {
      const addressText = list.length ? list.map(i => `http://${i.address}:${shown}`).join('  ') : '（未找到，请确认电脑已连上路由器 Wi-Fi 或网线）';
      const accessLines = [
        ...(qrLines.length ? ['手机连同一个 Wi-Fi，直接扫码打开：', ...qrLines.map(line => '  ' + line), ...(qrNote ? [qrNote] : []), ''] : []),
        ...(changeLines.length ? [...changeLines, ''] : []),
        `手机访问网址：${addressText}`,
        ...(password
          ? [
              `★ 首次访问密码：${password}`,
              '  （12 位字母数字，大小写都行；手机输一次后 30 天内免输）'
            ]
          : [
              '访问密码：沿用上次生成的密码（手机登录过一次后 30 天内免输）',
              '★ 没看到或忘了密码？双击「重置访问密码.cmd」即可一键换新密码'
            ]),
        `电脑本机同时观看：浏览器打开 ${origin} （本机免密码）`
      ];
      writeFileSync(join(dataDir, 'lan-access.txt'), accessLines.join('\r\n'), 'utf8');
    } else if (existsSync(join(dataDir, 'lan-access.txt'))) {
      rmSync(join(dataDir, 'lan-access.txt'), { force: true });
    }
  } catch { /* 写不了也不影响服务 */ }
}

// 给「显示手机二维码.cmd」用的独立页面：白底黑块，屏幕上放大了扫最稳。
function qrPage(url, password = null) {
  const escape = value => String(value).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const passwordBlock = password
    ? `<div class="pw-box"><span class="pw-label">首次访问密码</span><strong class="pw-value">${escape(password)}</strong><span class="pw-note">12 位字母数字，大小写都可以；手机输一次管 30 天</span></div>`
    : `<p class="hint">第一次打开需输入访问密码（沿用之前生成的密码；若忘记或没看到密码，双击文件夹里的「重置访问密码.cmd」即可一键生成新密码）。</p>`;
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>映库 · 手机扫码</title>
<style>
  :root{color-scheme:light}
  body{margin:0;padding:32px 16px 48px;background:#f3f4f6;color:#111827;text-align:center;
       font:16px/1.7 system-ui,-apple-system,"Microsoft YaHei",sans-serif}
  h1{margin:0 0 6px;font-size:22px}
  .sub{margin:0 0 24px;color:#6b7280;font-size:14px}
  .frame{display:inline-block;padding:18px;background:#fff;border-radius:16px;box-shadow:0 10px 30px #0000001a}
  .frame svg{display:block}
  .url{margin:22px 0 4px;font-size:24px;font-weight:700;letter-spacing:.5px;word-break:break-all}
  .pw-box{display:inline-flex;flex-direction:column;gap:4px;margin:16px auto 6px;padding:14px 22px;background:#fffbeb;border:1px solid #f59e0b;border-radius:12px}
  .pw-label{font-size:13px;color:#92400e;font-weight:600}
  .pw-value{font-size:26px;letter-spacing:2px;color:#111827;font-family:Consolas,ui-monospace,monospace}
  .pw-note{font-size:13px;color:#78350f}
  .hint{color:#6b7280;font-size:14px;margin:10px 0 0}
</style>
</head>
<body>
  <h1>手机扫码访问映库</h1>
  <p class="sub">手机和这台电脑连同一个 Wi-Fi，用相机或扫码器扫下面的二维码</p>
  <div class="frame">${toSvg(url, { scale: 8, margin: 4 })}</div>
  <p class="url">${escape(url)}</p>
  ${passwordBlock}
  <p class="hint">如果这个地址以后打不开了，说明路由器换了 IP，重新启动映库再看新地址。</p>
</body>
</html>`;
}

try {
  const instance = randomUUID();
  const result = await acquireLock(lock, { pid: process.pid, instance, startedAt: Date.now() - process.uptime() * 1000 }, {
    health: async () => {
      try { const res = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(1500) }); if (!res.ok) return { app: 'other' }; return await res.json(); } catch { return null; }
    }
  });
  if (!result.acquired) { console.log(`映库已在运行：${origin}`); process.exit(0); }
  ownsLock = true;
  const controlSecret = randomBytes(32).toString('hex');
  app = createApp({ dataDir, port, host, lan: lanRequested, controlSecret, instance, autoCompress: process.env.YINGKU_AUTO_COMPRESS !== '0', onShutdown: () => void stop() });
  await app.start();
  writeFileSync(runtime, JSON.stringify({ pid: process.pid, origin, instance: app.instance, controlSecret, lan: lanRequested, host }), { mode: 0o600 });
  console.log(`映库已启动：${origin}`);
  printAccessInfo();
  process.on('SIGINT', () => void stop());
  process.on('SIGTERM', () => void stop());
} catch (error) {
  await app?.close(); cleanup();
  console.error(error.code === 'EADDRINUSE' ? `启动失败：${port} 端口被其他程序占用，请停止占用程序后重试。` : `启动失败：${error.message}`);
  process.exitCode = 1;
}

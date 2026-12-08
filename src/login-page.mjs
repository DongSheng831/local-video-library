// 局域网登录页：只用最小依赖，避免登录前加载任何应用脚本。
export function loginPage({ error = '', notice = '', next = '/' } = {}) {
  const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex">
<title>映库 · 登录</title>
  <style>
  :root{color-scheme:dark}
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;min-height:100dvh;display:grid;place-items:center;padding:24px;
    background:radial-gradient(ellipse 70% 50% at 50% -10%,rgba(229,193,133,.14),transparent 65%),#08080a;
    color:#f5f3ef;font:16px/1.6 Inter,system-ui,-apple-system,"Microsoft YaHei",sans-serif}
  .card{width:100%;max-width:376px;background:rgba(17,17,22,.92);border:1px solid rgba(255,255,255,.1);border-radius:22px;padding:30px 26px;
    box-shadow:0 32px 100px rgba(0,0,0,.78),inset 0 1px 0 rgba(255,255,255,.06);backdrop-filter:blur(18px);-webkit-backdrop-filter:blur(18px)}
  h1{margin:0;font-size:20px;font-weight:600;letter-spacing:.08em;color:#f7f5f0}
  .brand{display:flex;align-items:center;gap:12px;margin-bottom:20px}
  .mark{width:38px;height:38px;border-radius:11px;background:rgba(229,193,133,.14);border:1px solid rgba(229,193,133,.34);
    display:grid;place-items:center;color:#e5c185;flex-shrink:0}
  p{margin:0 0 18px;color:#8b8992;font-size:14px}
  label{display:block;font-size:13px;color:#b8b6c0;margin-bottom:7px}
  input{width:100%;min-height:48px;padding:11px 14px;border-radius:12px;border:1px solid rgba(255,255,255,.12);
    background:rgba(255,255,255,.045);color:#f5f3ef;font-size:16px;transition:border-color .16s ease,box-shadow .16s ease,background .16s ease}
  input:focus{outline:none;background:rgba(255,255,255,.075);border-color:rgba(229,193,133,.55);box-shadow:0 0 0 3px rgba(229,193,133,.14)}
  button{width:100%;min-height:48px;margin-top:16px;border:0;border-radius:999px;background:#f5f3ef;color:#0c0c10;font-size:15px;font-weight:600;cursor:pointer;
    transition:background .15s ease,transform .12s ease}
  button:hover{background:#fff}
  button:active{transform:scale(.99)}
  .msg{margin:0 0 14px;padding:10px 13px;border-radius:11px;font-size:14px}
  .err{background:rgba(224,108,117,.14);border:1px solid rgba(224,108,117,.36);color:#ffb4bc}
  .notice{background:rgba(229,193,133,.1);border:1px solid rgba(229,193,133,.3);color:#f0d29e}
  .hint{margin-top:18px;color:#787680;font-size:13px}
</style>
</head>
<body>
  <div class="card">
    <div class="brand"><span class="mark" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" stroke="none"><path d="M8 5.5v13l11-6.5z"/></svg></span><h1>映库</h1></div>
    <p>这是局域网访问，请输入电脑上显示的访问密码。</p>
    ${error ? `<div class="msg err">${escape(error)}</div>` : ''}
    ${notice ? `<div class="msg notice">${escape(notice)}</div>` : ''}
    <form method="POST" action="/login">
      <input type="hidden" name="next" value="${escape(next)}">
      <label for="password">访问密码</label>
      <input id="password" name="password" type="password" autocomplete="current-password" autofocus required
             inputmode="text" autocapitalize="none" autocorrect="off" spellcheck="false"
             style="text-transform:lowercase">
      <button type="submit">登录</button>
    </form>
    <p class="hint">密码显示在电脑上「启动映库-局域网」的窗口里，<b>大小写都可以</b>。<br>登录后这台设备 30 天内免输密码。</p>
    <script>
      // 手机键盘可能自动大写首字母、或带上首尾空格：提交前帮用户清理掉
      (function () {
        var field = document.getElementById('password');
        function clean() { field.value = field.value.replace(/^\s+|\s+$/g, '').toLowerCase(); }
        field.addEventListener('input', clean);
        field.form.addEventListener('submit', clean);
      })();
    </script>
  </div>
</body>
</html>`;
}

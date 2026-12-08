import { randomBytes } from 'node:crypto';
import { AppError } from './errors.mjs';
import { COOKIE_NAME, safeEqualHex } from './lan.mjs';

export function readCookie(req, name) {
  const prefix = `${name}=`;
  return (req.headers.cookie || '').split(';').map(x => x.trim()).find(x => x.startsWith(prefix))?.slice(prefix.length) || '';
}

export function createSecurity({ origin, isLocalRequest, lanAuth = null, localHosts = new Set(['127.0.0.1','localhost','::1','[::1]']) }) {
  // 本机访问：沿用原来的本机会话，不需要密码
  const localSession = randomBytes(32).toString('hex');
  const localToken = randomBytes(32).toString('hex');

  function localSessionId(req) {
    return readCookie(req, `library_session_${new URL(origin()).port}`);
  }

  return {
    headers(res) {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
      res.setHeader('Cache-Control', 'no-store');
    },

    // Host 头必须是本机可用地址之一：既挡住「DNS 重绑定」这类伪造 Host 的访问，
    // 又允许手机用局域网 IP 直连（不再限定只能是 127.0.0.1）。
    host(req) {
      const raw = String(req.headers.host || '');
      if (!raw) throw new AppError(400, '缺少 Host 头');
      const name = raw.startsWith('[') ? raw.slice(0, raw.indexOf(']') + 1).toLowerCase() : raw.split(':')[0].toLowerCase();
      if (!localHosts.has(name)) throw new AppError(403, '只允许通过本机地址访问');
      if (req.headers['sec-fetch-site'] === 'cross-site') throw new AppError(403, '不接受跨站请求');
    },

    // 本机访问时下发本机会话 cookie（沿用原行为）
    setSession(req,res) {
      if (!isLocalRequest(req)) return;
      res.setHeader('Set-Cookie', `library_session_${new URL(origin()).port}=${localSession}; HttpOnly; SameSite=Strict; Path=/`);
    },

    // 解析本次请求的凭据：局域网请求必须有有效的设备会话
    resolve(req) {
      if (isLocalRequest(req)) {
        const cookie = localSessionId(req);
        if (!safeEqualHex(cookie, localSession)) throw new AppError(401, '服务已重启，请刷新页面');
        return { session: { id: 'local', name: '本机', token: localToken }, token: localToken, local: true };
      }
      const session = this.verifyDevice(req);
      if (!session) throw new AppError(401, '需要登录后才能访问');
      return { session, token: session.token, local: false };
    },

    // 只校验设备会话、不抛错：用于决定「给应用还是给登录页」
    verifyDevice(req) {
      if (isLocalRequest(req)) return { id: 'local', name: '本机', token: localToken };
      return lanAuth?.verify(readCookie(req, COOKIE_NAME)) || null;
    },

    // 兼容旧调用：只做鉴权
    read(req) { return this.resolve(req); },

    // 写入请求：在已鉴权的基础上再加一道同源校验（防 CSRF）
    write(req) {
      const result = this.resolve(req);
      const expected = `http://${req.headers.host}`;
      if (req.headers.origin !== expected) throw new AppError(403, '写入请求未通过来源校验');
      if (!safeEqualHex(req.headers['x-library-token'], result.token)) throw new AppError(403, '写入请求未通过本机验证');
      return result;
    },

    clearDeviceCookie(res) {
      res.setHeader('Set-Cookie', `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
    },

    setDeviceCookie(res, id) {
      const days = 30;
      res.setHeader('Set-Cookie', `${COOKIE_NAME}=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${days * 24 * 60 * 60}`);
    },

    get localTokenValue() { return localToken; }
  };
}

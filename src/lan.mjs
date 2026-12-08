// 局域网访问的密码与设备会话。
// 只在本机地址访问时不需要密码；一旦通过局域网地址访问，就必须先登录。
// 密码只存 scrypt 哈希，不存明文；每台设备一个随机会话，默认 30 天。
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';

const SESSION_DAYS = 30;
const SCRYPT_KEYLEN = 64;
const MAX_FAILURES = 8;          // 连续失败这么多次要等一会儿
const FAILURE_WINDOW_MS = 10 * 60 * 1000;
const BACKOFF_MS = 30 * 1000;

export const COOKIE_NAME = 'library_device';

const hex = length => randomBytes(length).toString('hex');
export const safeEqualHex = (a, b) =>
  typeof a === 'string' && typeof b === 'string' && a.length === b.length && /^[0-9a-f]+$/.test(a) &&
  timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));

// 输入归一化：手机键盘容易带出首字母大写、首尾空格、全角空格，
// 这些都不该导致登录失败。密码本身只用小写字母和数字，所以统一转小写。
function normalize(value) {
  return String(value ?? '')
    .replace(/[\u3000\u00a0]/g, ' ')   // 全角空格 / 不间断空格
    .trim()
    .toLowerCase();
}

function hashPassword(password, salt = hex(16)) {
  const hash = scryptSync(normalize(password), Buffer.from(salt, 'hex'), SCRYPT_KEYLEN).toString('hex');
  return { salt, hash };
}

function verifyPassword(password, record) {
  if (!record?.salt || !record?.hash) return false;
  try {
    const candidate = scryptSync(normalize(password), Buffer.from(record.salt, 'hex'), SCRYPT_KEYLEN).toString('hex');
    return safeEqualHex(candidate, record.hash);
  } catch {
    return false;
  }
}

// 首次启动生成一个好念、好输的密码（避开容易混淆的 0/O/1/l/I，也不带连字符，
// 免得手机上输错）。大小写不敏感，所以字母统一用小写。
const PASSWORD_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
function generatePassword(size = 12) {
  const bytes = randomBytes(size);
  let value = '';
  for (let i = 0; i < size; i++) value += PASSWORD_ALPHABET[bytes[i] % PASSWORD_ALPHABET.length];
  return value;
}

export function createLanAuth({ dataDir, enabled = false, initialPassword = null }) {
  const file = join(dataDir, 'lan.json');
  const temporary = `${file}.tmp`;
  let state = { version: 1, password: null, sessions: [], createdAt: null };

  if (existsSync(file)) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object') state = { ...state, ...parsed, sessions: Array.isArray(parsed.sessions) ? parsed.sessions : [] };
    } catch {
      // 文件损坏时不要静默丢密码：保留原文件，用新状态继续（下面会重写）
      state = { version: 1, password: null, sessions: [], createdAt: null, recovered: true };
    }
  }

  const persist = () => {
    writeFileSync(temporary, JSON.stringify(state, null, 2), { mode: 0o600 });
    renameSync(temporary, file);
  };

  let generatedPassword = null;
  if (!state.password && (enabled || initialPassword)) {
    // 只有真正启用局域网或显式传入初始密码时才生成密码，避免仅本机模式提前生成并吞掉首次密码。
    const initial = initialPassword || (generatedPassword = generatePassword());
    state.password = hashPassword(initial);
    state.createdAt = new Date().toISOString();
    persist();
  }

  const failures = [];

  function prune() {
    const now = Date.now();
    const before = state.sessions.length;
    state.sessions = state.sessions.filter(s => s && s.expiresAt > now);
    return state.sessions.length !== before;
  }

  function publicState() {
    const now = Date.now();
    return {
      enabled,
      passwordGenerated: Boolean(generatedPassword),
      createdAt: state.createdAt,
      devices: state.sessions.filter(s => s.expiresAt > now).map(s => ({ id: s.id.slice(0, 8), name: s.name || '设备', lastSeenAt: s.lastSeenAt, expiresAt: s.expiresAt }))
    };
  }

  function throttled() {
    const now = Date.now();
    while (failures.length && now - failures[0] > FAILURE_WINDOW_MS) failures.shift();
    if (failures.length < MAX_FAILURES) return 0;
    const last = failures[failures.length - 1];
    const wait = BACKOFF_MS - (now - last);
    return wait > 0 ? wait : 0;
  }

  return {
    get enabled() { return enabled; },
    get generatedPassword() { return generatedPassword; },
    get needsPassword() { return enabled; },
    dataFile: file,

    // 首次启动时把生成的密码交给调用方打印一次；之后不再可得
    takeGeneratedPassword() {
      const value = generatedPassword;
      generatedPassword = null;
      return value;
    },

    status() { return publicState(); },

    login(password, name = '') {
      const wait = throttled();
      if (wait > 0) return { ok: false, retryAfterMs: wait, error: '尝试次数过多，请稍后再试' };
      if (!verifyPassword(password, state.password)) {
        failures.push(Date.now());
        return { ok: false, error: '密码不正确' };
      }
      failures.length = 0;
      prune();
      const session = {
        id: hex(32),
        token: hex(32),
        name: String(name || '').slice(0, 40) || '设备',
        createdAt: Date.now(),
        lastSeenAt: Date.now(),
        expiresAt: Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000
      };
      state.sessions.push(session);
      persist();
      return { ok: true, id: session.id, token: session.token, expiresAt: session.expiresAt };
    },

    // 校验请求携带的设备会话；命中会顺延过期时间（滑动续期）
    verify(id) {
      if (!id) return null;
      const session = state.sessions.find(s => s && s.id === id);
      if (!session) return null;
      if (session.expiresAt <= Date.now()) {
        state.sessions = state.sessions.filter(s => s !== session);
        persist();
        return null;
      }
      session.lastSeenAt = Date.now();
      session.expiresAt = Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000;
      return session;
    },

    touch() { if (prune()) persist(); },

    logout(id) {
      const before = state.sessions.length;
      state.sessions = state.sessions.filter(s => s.id !== id);
      if (state.sessions.length !== before) persist();
    },

    logoutAll() {
      state.sessions = [];
      persist();
    },

    setPassword(password) {
      const value = normalize(password);
      if (value.length < 6) return { ok: false, error: '密码至少 6 位' };
      state.password = hashPassword(value);
      state.sessions = [];        // 改密码后所有设备需重新登录
      persist();
      return { ok: true, password: value };
    },

    resetPassword() {
      state.sessions = [];
      const value = generatePassword();
      state.password = hashPassword(value);
      generatedPassword = value;
      persist();
      return { ok: true, password: value };
    }
  };
}

export { generatePassword };
export const SESSION_TTL_DAYS = SESSION_DAYS;

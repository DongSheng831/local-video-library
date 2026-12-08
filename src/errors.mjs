export class AppError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
export function requireId(id) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
    throw new AppError(400, '无效的文件编号');
  }
  return id;
}
export function text(value, label, max, fallback = '') {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || value.trim().length > max || /\u0000/.test(value)) throw new AppError(400, `${label}格式不正确或过长`);
  return value.trim();
}

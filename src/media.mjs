import { createWriteStream, createReadStream, existsSync, renameSync, statSync, writeFileSync, rmSync, openSync, readSync, closeSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { finished } from 'node:stream/promises';
import { extname, join } from 'node:path';
import { AppError } from './errors.mjs';

export function storageError(error) {
  if (['ENOSPC','EDQUOT'].includes(error.code)) return new AppError(507, '硬盘空间不足，上传已取消；请释放空间后重试');
  if (['EACCES','EPERM','EBUSY'].includes(error.code)) return new AppError(503, '文件暂时被占用或无法写入，请稍后重试');
  return error;
}
export async function hashFile(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}
export function hashFileSync(path) {
  const hash = createHash('sha256'), fd = openSync(path, 'r');
  try {
    const buffer = Buffer.allocUnsafe(512 * 1024);
    let size;
    while ((size = readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, size));
    return hash.digest('hex');
  } finally { closeSync(fd); }
}
export async function receiveUpload(req, store, id, createStream = createWriteStream) {
  return receiveStoredUpload(req,{get:store.getVideo,tempPath:store.tempPath,filePath:store.videoPath,completeUpload:store.completeUpload,abandonUpload:store.abandonUpload},id,createStream);
}
export async function receiveStoredUpload(req, store, id, createStream = createWriteStream) {
  const row = store.get(id);
  if (row.state !== 'uploading') throw new AppError(409, '已完成的视频不能被重复上传覆盖');
  /**
   * 断点续传。
   * 手机在 Wi-Fi 上长时间传输很容易断开（屏幕休眠、后台标签页被系统挂起、信号波动），
   * 若断开后只能从头再传，大文件几乎不可能传完。
   * 这里保留已写入的前缀，并允许客户端用 `x-upload-offset` 声明从第几字节继续。
   * 不声明时（首次上传）保持原行为：从头写。
   */
  const requestedOffset = Number(req.headers['x-upload-offset']);
  const requested = Number.isSafeInteger(requestedOffset) && requestedOffset > 0 ? requestedOffset : 0;
  let received = 0;
  if (requested > 0 && existsSync(store.tempPath(id))) received = statSync(store.tempPath(id)).size;
  // 客户端要求的位置与磁盘上的实际长度不符时，无法安全续传，清掉重来
  if (requested === 0 || received !== requested) {
    rmSync(store.tempPath(id), { force: true });
    received = 0;
  }
  if (received > row.expectedSize) {
    rmSync(store.tempPath(id), { force: true });
    throw new AppError(400, '已接收的数据超过文件大小，请重新上传');
  }
  // 注意 expectedSize 为 0 时 0 === 0 会误判成「已收全」，但此时临时文件还没建，
  // 所以这里必须要求确实有已写入的内容（received > 0）。
  if (received > 0 && received === row.expectedSize) {
    // 已经收全，直接落地，不必重复传输
    renameSync(store.tempPath(id), store.filePath(id));
    return store.completeUpload(id, await hashFile(store.filePath(id)));
  }

  let writer;
  try {
    // 零字节文件：没有内容可写，直接落一个空文件后完成。
    // 不能走下面的写入流程——那样临时文件根本不会被创建，改名会失败。
    if (row.expectedSize === 0) {
      if (!existsSync(store.tempPath(id))) writeFileSync(store.tempPath(id), Buffer.alloc(0));
      renameSync(store.tempPath(id), store.filePath(id));
      return store.completeUpload(id, await hashFile(store.filePath(id)));
    }
    writer = received > 0
      ? createStream(store.tempPath(id), { flags: 'r+', start: received, flush: true })
      : createStream(store.tempPath(id), { flags: 'wx', flush: true });
    writer.on('error', () => {});
    let size = received;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > row.expectedSize) throw new AppError(400, '上传大小与所选文件不一致');
      await new Promise((resolve, reject) => writer.write(chunk, error => error ? reject(error) : resolve()));
    }
    if (size !== row.expectedSize) throw new AppError(400, '上传不完整，请重试');
    writer.end();
    await finished(writer);
    store.validateTemp?.(id);
    renameSync(store.tempPath(id), store.filePath(id));
    const contentHash = await hashFile(store.filePath(id));
    return store.completeUpload(id, contentHash);
  } catch (error) {
    /**
     * 关键区别：
     * - 连接被切断（非 AppError）→ 保留已写入的前缀，供下次续传；
     * - 内容确实不对（AppError，例如超出预期大小）→ 丢弃临时文件，避免留下坏数据；
     * - 前缀本身已丢失 → 没有可续传的东西，清掉上传记录。
     */
    if (writer) { writer.destroy(); await finished(writer).catch(() => {}); }
    const partialKept = !(error instanceof AppError) && existsSync(store.tempPath(id));
    if (!partialKept) store.abandonUpload(id);
    if (!req.destroyed) req.resume();
    const wrapped = storageError(error);
    // 告诉客户端已经收到多少字节，客户端据此从断点继续
    if (partialKept) wrapped.receivedBytes = statSync(store.tempPath(id)).size;
    throw wrapped;
  }
}
export async function readBody(req, max = 256 * 1024) {
  let size = 0; const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > max) { req.resume(); throw new AppError(413, '资料或封面过大'); }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
export async function readJson(req,limit=256*1024) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) throw new AppError(415, '请使用 JSON 资料请求');
  try {
    const value = JSON.parse((await readBody(req,limit)).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AppError(400, '资料格式不正确');
    return value;
  } catch (error) { if (error instanceof AppError) throw error; throw new AppError(400, '资料格式不正确'); }
}
export async function receiveCover(req, store, id) {
  return receivePreview(req,{get:store.getVideo,root:store.root,coverPath:store.coverPath,setCover:store.setCover},id);
}
export async function receivePreview(req, store, id) {
  const row=store.get(id);
  if (row.state !== 'ready') throw new AppError(409, '请先完成视频上传');
  const buffer = await readBody(req, 8 * 1024 * 1024);
  const png = buffer.length >= 24 && buffer.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])) && buffer.subarray(12,16).toString() === 'IHDR';
  const jpeg = buffer.length >= 4 && buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255 && buffer.at(-2) === 255 && buffer.at(-1) === 217;
  if (!png && !jpeg) throw new AppError(415, '封面仅支持 PNG 或 JPEG 图片');
  const temporary = join(store.root,'temp',`${id}.cover`);
  try {
    writeFileSync(temporary, buffer, { flush:true });
    renameSync(temporary,store.coverPath(id));
    return store.setCover(id, png ? 'image/png' : 'image/jpeg');
  } finally { rmSync(temporary,{force:true}); }
}
export function videoType(name) {
  return { '.mp4':'video/mp4', '.m4v':'video/mp4', '.webm':'video/webm', '.ogv':'video/ogg', '.ogg':'video/ogg', '.mov':'video/quicktime' }[extname(name).toLowerCase()] || 'application/octet-stream';
}
export function sendFile(req, res, path, type, originalName, download=false) {
  let size;
  try { size = statSync(path).size; } catch { throw new AppError(404, '本地文件缺失，请从备份恢复'); }
  res.setHeader('Content-Type',type);
  res.setHeader('Accept-Ranges','bytes');
  res.setHeader('Cross-Origin-Resource-Policy','same-origin');
  if (!download && type.startsWith('video/')) res.setHeader('Cache-Control', 'private, max-age=300');
  if (download || type === 'application/octet-stream') res.setHeader('Content-Disposition',`attachment; filename="file"; filename*=UTF-8''${encodeURIComponent(originalName || 'file')}`);
  let start=0, end=size-1;
  if (req.headers.range) {
    const match=/^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
    if (match && (match[1] || match[2])) {
      if (!match[1]) { start=Math.max(0,size-Number(match[2])); end=size-1; }
      else { start=Number(match[1]); end=match[2] ? Math.min(Number(match[2]),size-1) : size-1; }
    }
    if (!match || (!match[1] && !match[2]) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start < 0 || start >= size || (!match[1] && Number(match[2]) === 0)) {
      res.writeHead(416,{'Content-Range':`bytes */${size}`}); res.end(); return;
    }
    res.statusCode=206;
    res.setHeader('Content-Range',`bytes ${start}-${end}/${size}`);
  }
  res.setHeader('Content-Length',size === 0 ? 0 : end-start+1);
  if (req.method === 'HEAD' || size === 0) { res.end(); return; }
  const stream=createReadStream(path,{start,end});
  stream.on('error',()=>res.destroy());
  res.on('close',()=>stream.destroy());
  stream.pipe(res);
}

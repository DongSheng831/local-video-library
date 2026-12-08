import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { readdirSync, statSync, existsSync } from 'node:fs';
import { openStore } from './store.mjs';
import { createSecurity, readCookie } from './security.mjs';
import { AppError, requireId } from './errors.mjs';
import { readJson, receiveUpload, receiveCover, receiveStoredUpload, receivePreview, sendFile, videoType, storageError } from './media.mjs';
import { createLanAuth, COOKIE_NAME } from './lan.mjs';
import { loginPage } from './login-page.mjs';
import { createAutoCompressor } from './auto-compress.mjs';


// 免密只信任 TCP 对端，同时要求使用回环主机名；不信任转发头。
function isLoopbackAddress(value) {
  const address=String(value||'').toLowerCase().replace(/^::ffff:/,'');
  return address==='::1'||(isIP(address)===4&&address.startsWith('127.'));
}
function isLoopbackHost(value) {
  try { const host=new URL(`http://${value}`).hostname.toLowerCase();return host==='localhost'||host==='[::1]'||isLoopbackAddress(host); } catch { return false; }
}
export function isLocalRequest(req) {
  return isLoopbackAddress(req.socket?.remoteAddress)&&isLoopbackHost(req.headers.host);
}
// 只允许跳回站内路径，避免开放重定向
function safeNext(value) {
  const next = String(value || '/');
  return next.startsWith('/') && !next.startsWith('//') ? next : '/';
}
function deviceName(req) {
  const ua = String(req.headers['user-agent'] || '');
  const guess = /iPhone/i.test(ua) ? 'iPhone' : /iPad/i.test(ua) ? 'iPad' : /Android/i.test(ua) ? 'Android' : /Windows/i.test(ua) ? 'Windows' : /Macintosh/i.test(ua) ? 'Mac' : '设备';
  return guess;
}
function readBodyBuffer(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) { reject(new AppError(413, '请求内容过大')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readBodyText(req, limit = 8 * 1024) {
  return (await readBodyBuffer(req, limit)).toString('utf8');
}

const publicDir = fileURLToPath(new URL('../public/',import.meta.url));
const srcDir = fileURLToPath(new URL('.',import.meta.url));
// Newest source mtime: lets the launcher detect stale running processes after code updates.
function codeStamp(){let stamp=0;for(const dir of [srcDir,publicDir])for(const file of readdirSync(dir)){try{stamp=Math.max(stamp,Math.floor(statSync(join(dir,file)).mtimeMs));}catch{}}return stamp;}
const assets = { '/':'index.html', '/styles.css':'styles.css', '/app.js':'app.js', '/api.js':'api.js', '/upload.js':'upload.js', '/player.js':'player.js', '/ui.js':'ui.js', '/favicon.svg':'favicon.svg' };
const types = { '.html':'text/html; charset=utf-8', '.css':'text/css; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.svg':'image/svg+xml' };
assets['/classification.js']='classification.js';
assets['/pagination.js']='pagination.js';
assets['/tags.js']='tags.js';
assets['/reel.js']='reel.js';
assets['/visual-hash.js']='visual-hash.js';
assets['/triage.js']='triage.js';
assets['/dedupe.js']='dedupe.js';
// 手机端适配样式（放在 styles.css 之后加载）
assets['/mobile.css']='mobile.css';
Object.assign(assets,{'/images':'images.html','/image-styles.css':'image-styles.css','/image-gallery.js':'image-gallery.js','/image-upload.js':'image-upload.js','/image-viewer.js':'image-viewer.js','/image-layout.js':'image-layout.js','/image-stack.js':'image-stack.js'});
export function createApp({ dataDir, port=47821, createUploadStream, controlSecret, onShutdown, instance=randomUUID(), lan=false, host='127.0.0.1', lanPassword=null, requestLog=null, ffmpeg, ffprobe, autoCompress=false } = {}) {
  if (existsSync(join(dataDir,'.video-maintenance.json'))) throw new Error('存在未完成的视频维护，请先运行转码工具 --recover 恢复；不要手动删除维护标记');
  const store=openStore(dataDir, { ffmpeg, ffprobe }), stamp=codeStamp();
  const compressor = autoCompress && autoCompress.enabled !== false
    ? createAutoCompressor(store, { ...(ffmpeg ? { ffmpeg } : {}), ...(ffprobe ? { ffprobe } : {}), ...(autoCompress === true ? {} : autoCompress) })
    : null;
  let origin=`http://127.0.0.1:${port}`, boundPort=port, closing=false, closePromise;
  // 局域网设备需要登录，本机回环连接保留免密码体验。
  const lanEnabled = Boolean(lan) || !isLoopbackHost(host);
  const lanAuth = createLanAuth({ dataDir, enabled: lanEnabled, initialPassword: lanPassword });
  // Host 头允许的取值：回环 + 本机各网卡 IPv4（手机就是用这些地址连进来的）
  const localHosts = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
  for (const list of Object.values(networkInterfaces())) for (const item of list || []) if (item.family === 'IPv4') localHosts.add(item.address);
  const security = createSecurity({ origin: () => origin, isLocalRequest, lanAuth, localHosts });
  const uploads=new Set(), covers=new Set(), tasks=new Set();
  const imageUploads=new Set(), thumbnails=new Set();
  const json=(res,status,value)=>{ res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'}); res.end(JSON.stringify(value)); };
  const sendHtml=(res,status,body)=>{ res.writeHead(status,{'Content-Type':'text/html; charset=utf-8'}); res.end(body); };
  async function route(req,res) {
    security.headers(res);
    security.host(req);
    if (closing) throw new AppError(503,'视频库正在关闭');
    const url=new URL(req.url,origin), path=url.pathname, method=req.method;
    // lan 字段让启动脚本能看出「当前跑的是仅本机还是局域网」，模式不一致时才会重启
    if (path === '/health' && method === 'GET') { json(res,200,{app:'local-video-library',version:1,instance,codeStamp:stamp,lan:lanEnabled}); return; }
    if (path === '/internal/stop' && method === 'POST') {
      if (!controlSecret || req.headers['x-local-stop-token'] !== controlSecret) throw new AppError(403,'停止请求无效');
      json(res,200,{ok:true}); setImmediate(()=>onShutdown?.()); return;
    }
    // 诊断用：接收浏览器端上报的异常（默认关闭，仅在 requestLog 打开时生效）。
    // 手机上的报错只存在于浏览器里，服务端看不到；这个通道用于把真实原因取回来。
    if (path === '/client-log' && method === 'POST') {
      if (!requestLog) { res.writeHead(404); res.end(); return; }
      try {
        const body = await readBodyText(req);
        requestLog(`[浏览器] ${body.slice(0, 500)}`);
      } catch {}
      res.writeHead(204); res.end(); return;
    }
    // 登录相关路由（不需要事先鉴权）
    if (path === '/login' && method === 'POST') {
      const body = await readBodyText(req);
      const params = new URLSearchParams(body);
      const password = params.get('password') || '';
      const next = safeNext(params.get('next'));
      const result = lanAuth.login(password, deviceName(req));
      if (!result.ok) { sendHtml(res, 401, loginPage({ error: result.error, next })); return; }
      security.setDeviceCookie(res, result.id);
      res.writeHead(303, { Location: next }); res.end(); return;
    }
    if (path === '/logout' && method === 'POST') {
      const session = lanAuth.verify(readCookie(req, COOKIE_NAME));
      if (session) lanAuth.logout(session.id);
      security.clearDeviceCookie(res);
      res.writeHead(303, { Location: '/login' }); res.end(); return;
    }
    // 页面：本机或已登录的设备给应用，否则给登录页
    if (assets[path] && ['GET','HEAD'].includes(method)) {
      if (path === '/' || path === '/images') {
        if (security.verifyDevice(req)) security.setSession(req,res);
        else { sendHtml(res, 200, loginPage({ next: path })); return; }
      } else if (!security.verifyDevice(req)) {
        // 局域网未登录时不要吐任何脚本
        throw new AppError(401, '需要登录后才能访问');
      }
      const file=assets[path];
      const type=Object.entries(types).find(([ext])=>file.endsWith(ext))[1];
      sendFile(req,res,join(publicDir,file),type); return;
    }
    const auth = security.resolve(req);
    if (!['GET','HEAD'].includes(method)) security.write(req);
    if (path === '/api/session' && method === 'GET') { json(res,200,{token:auth.token,lan:!auth.local}); return; }
    if (path === '/api/image-library' && method === 'GET') { json(res,200,{stats:store.images.stats(),warnings:store.images.warnings}); return; }

    if (path === '/api/images' && method === 'GET') { json(res,200,store.images.list(Object.fromEntries(url.searchParams)));return; }
    if (path === '/api/images' && method === 'POST') { json(res,201,store.images.begin(await readJson(req)));return; }
    const imageMedia=/^\/(image-media|image-thumbnails)\/([^/]+)$/.exec(path);
    if(imageMedia && ['GET','HEAD'].includes(method)){
      const i=store.images.get(requireId(imageMedia[2]));if(i.state!=='ready')throw new AppError(404,'图片暂不可观看');
      if(imageMedia[1]==='image-thumbnails'){if(!i.thumbType)throw new AppError(404,'尚未生成缩略图');sendFile(req,res,store.images.coverPath(i.id),i.thumbType);}
      else sendFile(req,res,store.images.filePath(i.id),i.mime,i.originalName,url.searchParams.get('download')==='1');return;
    }
    const image=/^\/api\/images\/([^/]+)(?:\/(file|thumbnail|neighbors))?$/.exec(path);
    if(image){const id=requireId(image[1]),action=image[2];
      if(action==='neighbors' && method==='GET'){json(res,200,store.images.neighbors(id,Object.fromEntries(url.searchParams)));return;}
      if(['file','thumbnail'].includes(action) && method==='PUT'){
        if(imageUploads.has(id)||thumbnails.has(id))throw new AppError(409,'图片正在上传，请稍后重试');
        const lock=action==='file'?imageUploads:thumbnails;lock.add(id);
        try{json(res,200,action==='file'?await receiveStoredUpload(req,store.images,id,createUploadStream):await receivePreview(req,store.images,id));}finally{lock.delete(id);}return;
      }
      if(!action && method==='GET'){json(res,200,store.images.get(id));return;}
      if(!action && method==='PATCH'){json(res,200,store.images.update(id,await readJson(req)));return;}
      if(!action && method==='DELETE'){if(imageUploads.has(id)||thumbnails.has(id))throw new AppError(409,'请先取消上传再删除');store.images.delete(id);json(res,200,{ok:true});return;}
    }
    if (path === '/api/classification' && method === 'GET') { json(res,200,store.classification.get()); return; }
    if (path === '/api/classification' && method === 'PUT') { json(res,200,store.classification.save(await readJson(req,1024*1024))); return; }
    if (path === '/api/classification/preview' && method === 'POST') { json(res,200,store.classification.preview(await readJson(req))); return; }
    if (path === '/api/classification/apply' && method === 'POST') { json(res,200,store.classification.apply((await readJson(req)).token)); return; }
    if (path === '/api/classification/undo' && method === 'POST') { json(res,200,store.classification.undo((await readJson(req)).batchId)); return; }
    if (path === '/api/classification/metadata/status' && method === 'GET') { json(res,200,await store.classification.getMetadataStatus(url.searchParams.get('scope') || 'ungrouped')); return; }
    if (path === '/api/classification/metadata/scan' && method === 'POST') { json(res,200,await store.classification.startMetadataScan(await readJson(req))); return; }
    if (path === '/api/classification/metadata/cancel' && method === 'POST') { json(res,200,store.classification.cancelMetadataScan()); return; }
    if (path === '/api/triage/queue' && method === 'GET') { json(res,200,store.triage.queue(Object.fromEntries(url.searchParams))); return; }
    if (path === '/api/triage/status' && method === 'GET') { json(res,200,await store.triage.getStatus(url.searchParams.get('scope') || 'ungrouped')); return; }
    if (path === '/api/triage/scan' && method === 'POST') { json(res,200,await store.triage.startScan(await readJson(req))); return; }
    if (path === '/api/triage/scan/cancel' && method === 'POST') { json(res,200,store.triage.cancelScan()); return; }
    if (path === '/api/triage/fingerprints' && method === 'POST') { json(res,200,store.triage.saveClientFingerprints((await readJson(req,2*1024*1024)).items)); return; }
    if (path === '/api/triage/clusters' && method === 'GET') { json(res,200,store.triage.clusters(Object.fromEntries(url.searchParams))); return; }
    if (path === '/api/triage/duplicates' && method === 'GET') { json(res,200,store.triage.duplicates(Object.fromEntries(url.searchParams))); return; }
    if (path === '/api/triage/duplicates/dismiss' && method === 'POST') { json(res,200,store.triage.dismissDuplicateGroup((await readJson(req)).ids)); return; }
    if (path === '/api/triage/duplicates/reset-dismissed' && method === 'POST') { json(res,200,store.triage.resetDismissedDuplicates()); return; }
    const triageSimilar=/^\/api\/triage\/similar\/([^/]+)$/.exec(path);
    if (triageSimilar && method === 'GET') { json(res,200,store.triage.similarTo(requireId(triageSimilar[1]),Object.fromEntries(url.searchParams))); return; }
    if (path === '/api/triage/assign' && method === 'POST') { json(res,200,store.triage.assign(await readJson(req,512*1024))); return; }
    if (path === '/api/triage/restore' && method === 'POST') { json(res,200,store.triage.restore((await readJson(req,512*1024)).entries)); return; }
    if (path === '/api/library' && method === 'GET') { json(res,200,{groups:store.groups(),stats:store.stats(),tags:store.tags(),warnings:store.warnings,...(compressor?{compression:compressor.status()}:{})}); return; }
    if (path === '/api/compression/status' && method === 'GET') { json(res,200,compressor?compressor.status():{enabled:false}); return; }
    if (path === '/api/compression/start' && method === 'POST') {
      if (!compressor) throw new AppError(400,'当前未启用后台瘦身');
      const b=(req.headers['content-type']||'').includes('application/json')?await readJson(req):{};
      if (b.minBpp!==undefined&&(typeof b.minBpp!=='number'||!Number.isFinite(b.minBpp)||b.minBpp<0.01||b.minBpp>1)) throw new AppError(400,'minBpp 参数不正确');
      json(res,200,compressor.startLibrary(b.minBpp!==undefined?{minBpp:b.minBpp}:{})); return;
    }
    if (path === '/api/compression/stop' && method === 'POST') {
      if (!compressor) throw new AppError(400,'当前未启用后台瘦身');
      await compressor.stopAll(); json(res,200,compressor.status()); return;
    }
    if (path === '/api/videos' && method === 'GET') { json(res,200,store.list(Object.fromEntries(url.searchParams))); return; }
    if (path === '/api/videos' && method === 'POST') { json(res,201,store.beginVideo(await readJson(req))); return; }
    if (path === '/api/videos/move' && method === 'POST') {
      const b=await readJson(req); store.moveVideos(b.ids,b.groupId); json(res,200,{ok:true}); return;
    }
    if (path === '/api/videos/delete' && method === 'POST') {
      const b=await readJson(req); if (compressor && Array.isArray(b?.ids)) await Promise.all(b.ids.map(id => compressor.cancel(id))); json(res,200,store.deleteVideos(b.ids)); return;
    }
    if (path === '/api/videos/favorite' && method === 'POST') {
      const b=await readJson(req); json(res,200,store.favoriteVideos(b.ids,b.favorite)); return;
    }
    if (path === '/api/videos/tags' && method === 'POST') {
      const b=await readJson(req); json(res,200,store.addTagsToVideos(b.ids,b.tags)); return;
    }
    if (path === '/api/groups' && method === 'POST') { json(res,201,store.createGroup((await readJson(req)).name)); return; }
    if (path === '/api/groups/ensure' && method === 'POST') { json(res,200,store.ensureGroups((await readJson(req)).names)); return; }
    const group=/^\/api\/groups\/([^/]+)$/.exec(path);
    if (group) {
      const id=requireId(group[1]);
      if (method === 'PATCH') { json(res,200,store.renameGroup(id,(await readJson(req)).name)); return; }
      if (method === 'DELETE') { store.deleteGroup(id); json(res,200,{ok:true}); return; }
    }
    const media=/^\/(media|covers)\/([^/]+)$/.exec(path);
    if (media && ['GET','HEAD'].includes(method)) {
      const v=store.getVideo(requireId(media[2]));
      if (v.state !== 'ready') throw new AppError(404,'视频暂不可播放');
      if (media[1] === 'covers') {
        if (!v.coverType) throw new AppError(404,'尚未生成封面');
        sendFile(req,res,store.coverPath(v.id),v.coverType); return;
      }
      if (method === 'GET') compressor?.notePlaybackActivity?.();
      sendFile(req,res,store.videoPath(v.id),videoType(v.originalName),v.originalName); return;
    }
    const video=/^\/api\/videos\/([^/]+)(?:\/(file|cover))?$/.exec(path);
    if (video) {
      const id=requireId(video[1]), action=video[2];
      if (action === 'file' && method === 'PUT') {
        if (uploads.has(id) || covers.has(id)) throw new AppError(409,'此视频正在上传，请勿重复提交');
        uploads.add(id);
        try {
          const result = await receiveUpload(req,store,id,createUploadStream);
          if (!result.duplicate && result.state === 'ready') {
            const similarDuplicates = await store.triage.checkUploadVisualDuplicates(result.id);
            if (similarDuplicates.length > 0) result.similarDuplicates = similarDuplicates;
            if (compressor) compressor.enqueue(result.id);
          }
          json(res,200,result);
        }
        finally { uploads.delete(id); }
        return;
      }
      if (action === 'cover' && method === 'PUT') {
        if (covers.has(id) || uploads.has(id)) throw new AppError(409,'视频或封面正在上传');
        covers.add(id);
        try { json(res,200,await receiveCover(req,store,id)); } finally { covers.delete(id); }
        return;
      }
      if (!action && method === 'GET') { json(res,200,store.getVideo(id)); return; }
      if (!action && method === 'PATCH') { json(res,200,store.updateVideo(id,await readJson(req))); return; }
      if (!action && method === 'DELETE') {
        if (uploads.has(id) || covers.has(id)) throw new AppError(409,'请先取消上传再删除');
        await compressor?.cancel(id); store.deleteVideo(id); json(res,200,{ok:true}); return;
      }
    }
    throw new AppError(404,'未找到此页面');
  }
  const server=createServer((req,res)=>{
    // 可选请求日志：默认关闭。诊断实例用它把每个请求的结果打出来，
    // 这样手机上失败时能直接看到是哪一步、因为什么原因被拒。
    const beganAt=Date.now();
    if(requestLog){
      const describe=status=>{
        const bytes=req.headers['content-length'];
        requestLog(`${req.method} ${req.url} → ${status}（${Date.now()-beganAt}ms${bytes?`，声明 ${bytes} 字节`:''}）`);
      };
      res.on('finish',()=>describe(res.statusCode));
      res.on('close',()=>{ if(!res.writableFinished) describe('连接中断'); });
    }
    const task=route(req,res).catch(error=>{
      error=storageError(error);
      if (res.headersSent || res.destroyed) return;
      if (!(error instanceof AppError) && !['ECONNRESET','ERR_STREAM_PREMATURE_CLOSE'].includes(error.code)) console.error('Request failed:',error);
      // 断点续传：把「服务端已经收到多少字节」告诉客户端，客户端据此从断点继续，
      // 而不是把整个文件重传一遍（手机在 Wi-Fi 上断开是很常见的）。
      const body={error:error.status ? error.message : '操作未完成，请稍后重试'};
      if (Number.isSafeInteger(error.receivedBytes) && error.receivedBytes > 0) body.receivedBytes=error.receivedBytes;
      json(res,error.status || 500,body);
      if (!req.destroyed) req.resume();
    }).finally(()=>tasks.delete(task));
    tasks.add(task);
  });
  server.requestTimeout=0;
  server.headersTimeout=60000;
  server.timeout=120000;
  server.keepAliveTimeout=5000;
  return {
    get origin() { return origin; }, instance,
    get boundPort() { return boundPort; },
    get lanEnabled() { return lanEnabled; },
    // 首次启动生成的密码只交出去一次，由启动脚本打印
    takeLanPassword() { return lanAuth?.takeGeneratedPassword() ?? null; },
    get lanStatus() { return lanAuth?.status() ?? null; },
    async start() {
      await new Promise((resolve,reject)=>{ server.once('error',reject); server.listen(port,host,()=>{server.off('error',reject);resolve();}); });
      boundPort=server.address().port;
      origin=`http://127.0.0.1:${boundPort}`;
      return origin;
    },
    close() {
      if (closePromise) return closePromise;
      closing=true;
      closePromise=(async()=>{
        if (server.listening) { const done=new Promise(resolve=>server.close(resolve)); server.closeAllConnections(); await done; }
        await Promise.allSettled([...tasks]); await compressor?.close(); store.close();
      })();
      return closePromise;
    }
  };
}

import { randomUUID } from 'node:crypto';
import { mkdirSync, statSync, existsSync, openSync, readSync, closeSync, rmSync, readdirSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { AppError, requireId, text } from './errors.mjs';
import { ensureColumns, resolveCachedHash } from './db.mjs';
import { hashFileSync } from './media.mjs';

// A bounded signature check selects a trusted raster MIME. Decoding remains the browser's job.
export function rasterType(b) {
  if (b.length>=33 && b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])) && b.readUInt32BE(8)===13 && b.toString('ascii',12,16)==='IHDR' && b.readUInt32BE(16)>0 && b.readUInt32BE(20)>0) return 'image/png';
  if (b.length>=4 && b[0]===255 && b[1]===216 && b[2]===255) return 'image/jpeg';
  if (b.length>=16 && b.toString('ascii',0,4)==='RIFF' && b.toString('ascii',8,12)==='WEBP' && ['VP8 ','VP8L','VP8X'].includes(b.toString('ascii',12,16))) return 'image/webp';
  if (b.length>=13 && ['GIF87a','GIF89a'].includes(b.toString('ascii',0,6)) && b.readUInt16LE(6)>0 && b.readUInt16LE(8)>0) return 'image/gif';
  if (b.length>=24 && b.toString('ascii',4,8)==='ftyp') {
    const end=b.readUInt32BE(0);
    if(end>=24 && end<=b.length && end%4===0){
      for(let i=8;i<end;i+=4) if(i!==12 && ['avif','avis'].includes(b.toString('ascii',i,i+4)))return 'image/avif';
    }
  }
  throw new AppError(415,'支持 JPEG、PNG、WebP、GIF、AVIF 图片；此文件未识别为支持的图片');
}
function fileType(path) { const fd=openSync(path,'r');try{const b=Buffer.alloc(4096),n=readSync(fd,b,0,b.length,0);return rasterType(b.subarray(0,n));}finally{closeSync(fd);} }
function dimension(value, fallback=null){if(value===undefined)return fallback;if(!Number.isSafeInteger(value)||value<1||value>100000)throw new AppError(400,'图片尺寸不正确');return value;}
export function createImages(db,dataRoot) {
  const root=join(dataRoot,'images');for(const folder of ['originals','thumbnails','temp'])mkdirSync(join(root,folder),{recursive:true});
  db.exec(`CREATE TABLE IF NOT EXISTS images (
    id TEXT PRIMARY KEY,title TEXT NOT NULL,originalName TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('uploading','ready','deleting')),
    expectedSize INTEGER NOT NULL,size INTEGER NOT NULL DEFAULT 0,mime TEXT,width INTEGER,height INTEGER,
    thumbType TEXT,thumbVersion INTEGER NOT NULL DEFAULT 0,createdAt INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS images_order ON images(state,createdAt,id);
    CREATE INDEX IF NOT EXISTS images_title ON images(title COLLATE NOCASE,id);`);
  ensureColumns(db, 'images', [
    ['contentHash', 'TEXT'],
    ['hashMtime', 'REAL'],
    ['favorite', 'INTEGER NOT NULL DEFAULT 0'],
  ]);
  const filePath=id=>join(root,'originals',requireId(id)),tempPath=id=>join(root,'temp',`${requireId(id)}.part`),coverPath=id=>join(root,'thumbnails',requireId(id));
  const raw=id=>db.prepare('SELECT * FROM images WHERE id=?').get(requireId(id));
  const ensure=id=>{const r=raw(id);if(!r)throw new AppError(404,'图片不存在');return r;};
  const map=r=>r?{...r,favorite:Boolean(r.favorite),missing:r.state==='ready'&&!existsSync(filePath(r.id))}:null;
  function finishDelete(id){for(const path of [filePath(id),tempPath(id),coverPath(id),join(root,'temp',`${id}.cover`)])rmSync(path,{force:true});db.prepare('DELETE FROM images WHERE id=?').run(id);}
  function validate(id,path){const r=ensure(id);if(statSync(path).size!==r.expectedSize)throw new AppError(400,'上传不完整，请重试');return fileType(path);}
  function resolveHash(row){return resolveCachedHash(db,'images',filePath(row.id),row);}
  function findDuplicate(contentHash,exceptId,expectedSize){
    const sql=expectedSize===undefined
      ?"SELECT id,contentHash,hashMtime FROM images WHERE state='ready' AND id!=?"
      :"SELECT id,contentHash,hashMtime FROM images WHERE state='ready' AND size=? AND id!=?";
    const rows=expectedSize===undefined?db.prepare(sql).all(exceptId):db.prepare(sql).all(expectedSize,exceptId);
    for(const row of rows)
      if(resolveHash(row)===contentHash)return row;
    return null;}
  function completeUpload(id,contentHash,dedupe=true){const r=ensure(id);if(r.state!=='uploading')throw new AppError(409,'图片已上传或正在删除');const mime=validate(id,filePath(id));
    if(contentHash&&dedupe){const duplicate=findDuplicate(contentHash,id,r.expectedSize);if(duplicate){finishDelete(id);return {duplicate:true,existing:map(raw(duplicate.id))}};}
    db.prepare("UPDATE images SET state='ready',size=expectedSize,mime=?,contentHash=?,hashMtime=? WHERE id=?").run(mime,contentHash??null,contentHash?statSync(filePath(id)).mtimeMs:null,id);return map(raw(id));}
  function filter(query={}){
    let where="state IN ('ready','deleting')";const args=[],q=text(query.q,'搜索文字',200);
    if(query.view==='favorites'){where+=' AND favorite=1';}
    if(q){where+=' AND (instr(lower(title),lower(?))>0 OR instr(lower(originalName),lower(?))>0)';args.push(q,q);}
    const title=query.sort==='title',asc=title||query.sort==='oldest',key=title?'title COLLATE NOCASE':'createdAt',direction=asc?'ASC':'DESC';
    const limit=Math.min(48,Math.max(1,Math.floor(Number(query.limit)||12)));
    return {where,args,key,asc,limit,order:`${key} ${direction},id ${direction}`,reverse:`${key} ${asc?'DESC':'ASC'},id ${asc?'DESC':'ASC'}`};
  }
  const images={root,filePath,tempPath,coverPath,get:id=>map(ensure(id)),
    begin(meta){
      const originalName=text(meta.originalName,'文件名',500),title=text(meta.title,'标题',200,originalName.replace(/\.[^.]+$/,'').slice(0,200));
      if(!originalName||!title)throw new AppError(400,'文件名和标题不能为空');
      if(!Number.isSafeInteger(meta.expectedSize)||meta.expectedSize<1)throw new AppError(400,'图片文件大小不正确');
      const id=randomUUID();db.prepare("INSERT INTO images(id,title,originalName,state,expectedSize,createdAt) VALUES(?,?,?,'uploading',?,?)").run(id,title,originalName,meta.expectedSize,Date.now());return map(raw(id));
    },validateTemp:id=>validate(id,tempPath(id)),completeUpload,
    abandonUpload(id){const r=raw(id);if(r?.state==='uploading'){db.prepare("UPDATE images SET state='deleting' WHERE id=?").run(id);finishDelete(id);}},
    update(id,patch){const r=ensure(id);if(r.state!=='ready')throw new AppError(409,'图片暂不可修改');const title=text(patch.title,'标题',200,r.title);if(!title)throw new AppError(400,'标题不能为空');const fav=patch.favorite===undefined?(r.favorite?1:0):(patch.favorite?1:0);db.prepare('UPDATE images SET title=?,width=?,height=?,favorite=? WHERE id=?').run(title,dimension(patch.width,r.width),dimension(patch.height,r.height),fav,id);return map(raw(id));},
    setCover(id,type){const r=ensure(id);if(r.state!=='ready')throw new AppError(409,'请先完成图片上传');db.prepare('UPDATE images SET thumbType=?,thumbVersion=thumbVersion+1 WHERE id=?').run(type,id);return map(raw(id));},
    delete(id){ensure(id);db.prepare("UPDATE images SET state='deleting' WHERE id=?").run(id);finishDelete(id);},
    list(query={}){const f=filter(query),total=db.prepare(`SELECT count(*) AS n FROM images WHERE ${f.where}`).get(...f.args).n,pages=Math.ceil(total/f.limit),page=Math.min(Math.max(1,pages),Math.max(1,Math.floor(Number(query.page)||1)));const items=db.prepare(`SELECT * FROM images WHERE ${f.where} ORDER BY ${f.order} LIMIT ? OFFSET ?`).all(...f.args,f.limit,(page-1)*f.limit).map(map);return {items,total,page,pages,limit:f.limit};},
    neighbors(id,query={}){
      const f=filter(query),r=db.prepare(`SELECT * FROM images WHERE ${f.where} AND id=?`).get(...f.args,requireId(id));
      if(!r)throw new AppError(404,'当前筛选中没有此图片');
      const value=query.sort==='title'?r.title:r.createdAt,before=f.asc?'<':'>',after=f.asc?'>':'<';
      const clause=op=>`(${f.key} ${op} ? OR (${f.key}=? AND id ${op} ?))`,args=[...f.args,value,value,id];
      const position=db.prepare(`SELECT count(*) AS n FROM images WHERE ${f.where} AND ${clause(before)}`).get(...args).n+1;
      const total=db.prepare(`SELECT count(*) AS n FROM images WHERE ${f.where}`).get(...f.args).n;
      const previous=map(db.prepare(`SELECT * FROM images WHERE ${f.where} AND state='ready' AND ${clause(before)} ORDER BY ${f.reverse} LIMIT 1`).get(...args));
      const next=map(db.prepare(`SELECT * FROM images WHERE ${f.where} AND state='ready' AND ${clause(after)} ORDER BY ${f.order} LIMIT 1`).get(...args));
      return {currentId:id,previous,next,position,total,page:Math.floor((position-1)/f.limit)+1};
    },
    stats(){return {...db.prepare("SELECT count(*) AS total,COALESCE(sum(size),0) AS bytes,COALESCE(sum(CASE WHEN favorite=1 THEN 1 ELSE 0 END),0) AS favorites FROM images WHERE state IN ('ready','deleting')").get()};},
    recover(){const warnings=[];for(const r of db.prepare("SELECT * FROM images WHERE state!='ready'").all()){
      try{if(r.state==='uploading'&&existsSync(filePath(r.id))){try{completeUpload(r.id,hashFileSync(filePath(r.id)),false);continue;}catch(e){if(!(e instanceof AppError))throw e;}}
        db.prepare("UPDATE images SET state='deleting' WHERE id=?").run(r.id);finishDelete(r.id);
      }catch(e){warnings.push({id:r.id,message:e.message});}
    }for(const file of readdirSync(join(root,'temp'))){try{rmSync(join(root,'temp',file),{force:true});}catch(e){warnings.push({message:e.message});}}return warnings;}
  };images.warnings=images.recover();return images;
}

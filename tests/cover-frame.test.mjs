import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

function fixture({length=10,frame=t=>t<3?'black':'normal',stall=false,error=false}={}){
 const revoked=[],videos=[],canvases=[];
 const pixels=kind=>{const data=new Uint8ClampedArray(96*54*4);for(let i=0;i<data.length;i+=4){const value=kind==='black'?0:kind==='dark'?(i%400===0?35:5):120;data[i]=data[i+1]=data[i+2]=value;data[i+3]=255;}return data;};
 const document={createElement(tag){
  if(tag==='video'){
   const listeners=new Map();let time=0;
   const video={duration:length,videoWidth:320,videoHeight:180,readyState:2,seeking:false,paused:true,loads:0,
    addEventListener(name,fn){if(!listeners.has(name))listeners.set(name,new Set());listeners.get(name).add(fn);},removeEventListener(name,fn){listeners.get(name)?.delete(fn);},emit(name){for(const fn of [...(listeners.get(name)||[])])fn();},
    set src(value){this.address=value;if(!stall)queueMicrotask(()=>{if(error){this.emit('error');return;}this.emit('loadedmetadata');this.emit('loadeddata');});},
    get currentTime(){return time;},set currentTime(value){time=value;this.seeking=true;if(!stall)queueMicrotask(()=>{this.seeking=false;this.emit('seeked');});},
    pause(){this.paused=true;},removeAttribute(){this.address='';},load(){this.loads++;},listenerCount(){return [...listeners.values()].reduce((n,s)=>n+s.size,0);}};videos.push(video);return video;
  }
  const canvas={width:0,height:0,time:0,getContext(){return {drawImage(source){canvas.time=source.currentTime??source.time;},getImageData(){return {data:pixels(frame(canvas.time))};}};},toBlob(fn){fn(new Blob([String(canvas.time)],{type:'image/jpeg'}));}};canvases.push(canvas);return canvas;
 }};
 const source=readFileSync(new URL('../public/upload.js',import.meta.url),'utf8').replace(/^import .*;\s*$/gm,'').replace(/export (async )?function /g,(_,prefix)=>`${prefix||''}function `);
 const context={document,Blob,Uint8ClampedArray,URL:{createObjectURL:()=> 'blob:synthetic',revokeObjectURL:url=>revoked.push(url)},setTimeout,clearTimeout,queueMicrotask,requestAnimationFrame:fn=>{queueMicrotask(fn);return 1;},cancelAnimationFrame(){}};
 runInNewContext(source+'\nthis.extract=extractPreview;this.capture=typeof captureVideoFrame==="function"?captureVideoFrame:null;',context);
 return {extract:context.extract,capture:context.capture,revoked,videos,document};
}

test('automatic cover skips a black intro and captures a later real frame',async()=>{
 const f=fixture();const result=await f.extract(new Blob(['synthetic']));assert.ok(Number(await result.cover.text())>=3,'封面应来自黑片头后的画面');assert.equal(result.width,320);assert.equal(result.height,180);assert.deepEqual(f.revoked,['blob:synthetic']);assert.equal(f.videos[0].listenerCount(),0);
});
test('all black candidates preserve decoded metadata without returning a black cover',async()=>{
 const f=fixture({frame:()=> 'black'}),result=await f.extract(new Blob(['synthetic']));assert.equal(result.cover,null);assert.match(result.warning,/未找到|较暗|近黑/);assert.equal(result.duration,10);assert.equal(result.width,320);assert.equal(result.height,180);assert.equal(f.videos[0].address,'');assert.deepEqual(f.revoked,['blob:synthetic']);
});
test('a dark scene with visible detail is usable',async()=>{
 const f=fixture({frame:()=> 'dark'});const result=await f.extract('/synthetic-media');assert.ok(result.cover);assert.deepEqual(f.revoked,[]);
});
test('short clips capture an available frame without waiting for a no-op seek',async()=>{
 const f=fixture({length:.1,frame:()=> 'normal'});const result=await f.extract(new Blob(['synthetic']));assert.equal(result.duration,.1);assert.ok(result.cover);
});
test('manual capture uses the selected time and permits deliberate dark or black artwork',async()=>{
 const f=fixture({frame:()=> 'black'});assert.equal(typeof f.capture,'function','需要共享的手动取帧函数');const video=f.document.createElement('video');video.currentTime=7;await new Promise(resolve=>setImmediate(resolve));const result=await f.capture(video);assert.equal(Number(await result.cover.text()),7);assert.equal(result.width,320);assert.equal(result.height,180);
});
test('manual capture rejects an undecoded frame',async()=>{
 const f=fixture();assert.equal(typeof f.capture,'function','需要共享的手动取帧函数');const video=f.document.createElement('video');video.readyState=1;await assert.rejects(f.capture(video),/画面|就绪|加载/);
});
test('sampling includes a late usable frame after a long black introduction',async()=>{
 const f=fixture({frame:t=>t<9.8?'black':'normal'});const result=await f.extract('/synthetic-media');assert.ok(Number(await result.cover.text())>=9.8);
});
test('metadata timeout removes listeners and revokes an owned media URL',async()=>{
 const f=fixture({stall:true});await assert.rejects(f.extract(new Blob(['synthetic']),{timeoutMs:30}),/超时/);assert.equal(f.videos[0].listenerCount(),0);assert.equal(f.videos[0].address,'');assert.deepEqual(f.revoked,['blob:synthetic']);
});
test('decode failure is reported separately and does not produce a cover',async()=>{
 const f=fixture({error:true});await assert.rejects(f.extract('/synthetic-media'),/浏览器无法读取/);assert.equal(f.videos[0].listenerCount(),0);assert.equal(f.videos[0].address,'');assert.deepEqual(f.revoked,[]);
});

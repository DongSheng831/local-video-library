import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
const path=new URL('../public/upload.js',import.meta.url);
const module=existsSync(path)?await import(path):null;
function element(){const listeners=new Map();return {hidden:false,disabled:false,value:'',files:[],src:'',textContent:'',readyState:2,seeking:false,duration:10,currentTime:0,paused:true,
 addEventListener(name,fn){if(!listeners.has(name))listeners.set(name,[]);listeners.get(name).push(fn);},async emit(name){await Promise.all((listeners.get(name)||[]).map(fn=>fn({target:this})));},pause(){this.paused=true;},load(){this.loads=(this.loads||0)+1;},removeAttribute(name){this[name]='';}};}
function fixture(captureFrame=async()=>({cover:new Blob(['frame'],{type:'image/jpeg'})})){
 assert.equal(typeof module?.setupCoverPicker,'function','需要手动选帧控件');
 const options=Object.fromEntries(['dialog','input','video','panel','choose','capture','preview','status','timeline','timeLabel'].map(key=>[key,element()])),revoked=[],busy=[];
 const picker=module.setupCoverPicker({...options,captureFrame,onBusy:value=>busy.push(value),urlApi:{createObjectURL:()=> 'blob:preview-'+busy.length,revokeObjectURL:url=>revoked.push(url)}});picker.reset({id:'video-a',available:true});return {...options,picker,revoked,busy};
}
test('choosing a frame loads media only on request and keeps the result pending locally',async()=>{
 const f=fixture();assert.equal(f.video.src,'');assert.equal(f.picker.cover,null);await f.choose.emit('click');assert.equal(f.video.src,'/media/video-a');await f.capture.emit('click');assert.equal(await f.picker.cover.text(),'frame');assert.equal(f.preview.hidden,false);assert.equal(f.picker.busy,false);
});
test('a later uploaded image wins over an earlier pending screenshot',async()=>{
 let resolve;const f=fixture(()=>new Promise(r=>resolve=r));await f.choose.emit('click');const pending=f.capture.emit('click');assert.equal(f.picker.busy,true);const image=new Blob(['custom'],{type:'image/png'});f.input.files=[image];await f.input.emit('change');resolve({cover:new Blob(['old-frame'])});await pending;assert.equal(f.picker.cover,image);assert.equal(f.picker.busy,false);
});
test('closing and reopening another video ignores a late screenshot and releases media',async()=>{
 let resolve;const f=fixture(()=>new Promise(r=>resolve=r));await f.choose.emit('click');const pending=f.capture.emit('click');await f.dialog.emit('close');f.picker.reset({id:'video-b',available:true});resolve({cover:new Blob(['old-frame'])});await pending;assert.equal(f.picker.cover,null);assert.equal(f.video.src,'');await f.choose.emit('click');assert.equal(f.video.src,'/media/video-b');
});
test('failed capture retains the already selected cover',async()=>{
 let fail=false;const f=fixture(async()=>{if(fail)throw Error('合成失败');return {cover:new Blob(['good'])};});await f.choose.emit('click');await f.capture.emit('click');const prior=f.picker.cover;fail=true;await f.capture.emit('click');assert.equal(f.picker.cover,prior);assert.match(f.status.textContent,/合成失败/);assert.equal(f.picker.busy,false);
});
test('time selection pauses the preview and seeks; a seeking frame cannot be captured',async()=>{
 const f=fixture();await f.choose.emit('click');await f.video.emit('loadedmetadata');f.timeline.value='6.5';await f.timeline.emit('input');assert.equal(f.video.currentTime,6.5);assert.equal(f.video.paused,true);f.video.seeking=true;await f.video.emit('seeking');assert.equal(f.capture.disabled,true);assert.equal(f.picker.cover,null);
});
test('reset revokes preview URLs, discards unsaved covers and disables missing media',async()=>{
 const f=fixture();await f.choose.emit('click');await f.capture.emit('click');f.picker.reset({id:'missing',available:false});assert.ok(f.revoked.length);assert.equal(f.picker.cover,null);assert.equal(f.choose.disabled,true);assert.equal(f.panel.hidden,true);assert.equal(f.video.src,'');
});

test('late duration metadata enables the timeline when duration becomes finite',async()=>{
 const f=fixture();f.video.duration=Infinity;await f.choose.emit('click');await f.video.emit('loadedmetadata');assert.equal(f.timeline.disabled,true);
 f.video.duration=10;await f.video.emit('durationchange');assert.equal(f.timeline.disabled,false);assert.equal(Number(f.timeline.max),10);
});
test('media updates do not overwrite a dragged slider; release commits the chosen time',async()=>{
 const f=fixture();await f.choose.emit('click');await f.timeline.emit('pointerdown');f.timeline.value='6.5';await f.video.emit('timeupdate');assert.equal(Number(f.timeline.value),6.5);
 await f.timeline.emit('pointerup');assert.equal(f.video.currentTime,6.5);assert.equal(f.video.paused,true);
 f.video.currentTime=7;await f.video.emit('timeupdate');assert.equal(Number(f.timeline.value),7);
});

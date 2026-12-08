import test from 'node:test';import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';import {runInNewContext} from 'node:vm';
function fixture(exit,delayClose=false){
 const source=readFileSync(new URL('../public/player.js',import.meta.url),'utf8'),start=source.indexOf("  document.getElementById('player-edit').onclick="),end=source.indexOf("  document.getElementById('related-list').onclick=",start);
 const actions=[],button={},closed=[],video={pause(){actions.push('pause');},webkitDisplayingFullscreen:false},dialog={contains:()=>false,classList:{remove:name=>actions.push('remove '+name)},addEventListener(name,fn){if(name==='close')closed.push(fn);},close(){actions.push('close');if(!delayClose)queueMicrotask(releaseClose);}},document={getElementById:()=>button,fullscreenElement:null};
 const context={document,video,dialog,playerDialog:dialog,current:{id:'a'},revision:1,edit:async id=>actions.push('edit '+id),toast:message=>actions.push('error '+message)};if(exit){document.fullscreenElement=dialog;document.exitFullscreen=exit;}
 function releaseClose(){actions.push('release media');context.revision++;context.current=null;for(const fn of closed.splice(0))fn();}
 runInNewContext(source.slice(start,end),context);return {button,context,actions,dialog,video,releaseClose};
}
test('播放器编辑先暂停关闭视频层，再打开同一视频编辑',async()=>{
 const f=fixture();await f.button.onclick();assert.deepEqual(f.actions,['pause','remove is-pseudo-fullscreen','close','release media','edit a']);
});
test('等待自己的全屏退出后才进入编辑',async()=>{
 let done;const f=fixture(()=>new Promise(r=>done=r)),pending=f.button.onclick();assert.deepEqual(f.actions,['pause']);done();await pending;assert.equal(f.actions.at(-1),'edit a');assert.ok(f.actions.includes('close'));
});
test('全屏退出等待期间换条不关闭或编辑新视频',async()=>{
 let done;const f=fixture(()=>new Promise(r=>done=r)),pending=f.button.onclick();f.context.revision++;f.context.current={id:'b'};done();await pending;assert.deepEqual(f.actions,['pause']);
});
test('退出全屏失败保持播放器并提示，不在后方打开编辑',async()=>{
 const f=fixture(async()=>{throw Error('合成退出失败');});await f.button.onclick();assert.deepEqual(f.actions,['pause','error 合成退出失败']);
});
test('关闭事件延迟时等待媒体清理完成，即使编辑请求可以立即返回',async()=>{
 const f=fixture(null,true),pending=f.button.onclick();assert.deepEqual(f.actions,['pause','remove is-pseudo-fullscreen','close']);f.releaseClose();await pending;assert.deepEqual(f.actions.slice(-2),['release media','edit a']);
});
test('等待关闭事件期间重新打开播放器，不迟到打开旧视频编辑',async()=>{
 const f=fixture(null,true),pending=f.button.onclick();f.context.revision++;f.context.current={id:'b'};f.releaseClose();await pending;assert.ok(!f.actions.some(x=>x.startsWith('edit ')));
});

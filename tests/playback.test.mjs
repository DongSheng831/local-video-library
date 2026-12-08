import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

function fixture({delayGet,delayFavorite}={}) {
  const elements=new Map(),patches=[];let resolveGet,resolveFavorite;
  function el(id){
    if(!elements.has(id))elements.set(id,{id,open:false,value:'1',currentTime:0,duration:100,ended:false,src:'',classList:{add(){},remove(){},toggle(){return false;},contains(){return false;}},listeners:{},addEventListener(k,fn){this.listeners[k]=fn;},setAttribute(){},getAttribute(){return null;},querySelector(){return el(id+'-child');},showModal(){this.open=true;},pause(){this.onpause?.();},play(){return Promise.resolve();},load(){},removeAttribute(name){this[name]='';}});
    return elements.get(id);
  }
  const videos={A:{id:'A',title:'First',favorite:false,duration:100,progress:0,tags:[],size:10,groupId:null},B:{id:'B',title:'Second',favorite:false,duration:100,progress:0,tags:[],size:10,groupId:null}};
  const api=async(path,method,body)=>{
    if(path.startsWith('/api/videos?'))return {items:[]};
    const id=path.split('/').at(-1);
    if(method==='PATCH'){
      patches.push({id,body});
      if(body.favorite!==undefined&&id==='A'&&delayFavorite)return new Promise(resolve=>{resolveFavorite=()=>resolve({...videos.A,favorite:true});});
      return {...videos[id],...body};
    }
    if(id==='A'&&delayGet)return new Promise(resolve=>{resolveGet=()=>resolve(videos.A);});
    return videos[id];
  };
  const source=readFileSync(new URL('../public/player.js',import.meta.url),'utf8').replace(/^import .*;\s*$/gm,'').replace(/export function /g,'function ');
  const sandbox={api,document:{getElementById:el,querySelector(){return null;},addEventListener(){},removeEventListener(){},fullscreenElement:null},icon:()=>'',escapeHtml:String,duration:String,bytes:String,toast(){},setTimeout,clearTimeout,matchMedia:()=>({matches:false})};
  runInNewContext(source+'\nthis.factory=setupPlayer;',sandbox);
  const player=sandbox.factory({refresh:async()=>{},edit(){}});
  const tick=()=>new Promise(resolve=>setImmediate(resolve));
  return {player,video:el('main-video'),favorite:el('player-favorite'),dialog:el('player-dialog'),patches,tick,finishGet:()=>resolveGet(),finishFavorite:()=>resolveFavorite()};
}

test('late opening result cannot replace a more recently selected video',async()=>{
  const f=fixture({delayGet:true});
  const first=f.player.open('A');await f.tick();
  await f.player.open('B');f.finishGet();await first;
  assert.equal(f.video.src,'/media/B');
  assert.equal(f.player.current.id,'B');
});
test('late favorite response cannot attach the next video progress to the old video',async()=>{
  const f=fixture({delayFavorite:true});await f.player.open('A');f.video.onloadedmetadata();
  const favorite=f.favorite.onclick();await f.tick();await f.player.open('B');f.video.onloadedmetadata();
  f.finishFavorite();await favorite;f.video.currentTime=55;f.video.pause();await f.tick();
  assert.equal(f.player.current.id,'B');
  assert.equal(f.patches.at(-1).id,'B');
  assert.equal(f.patches.at(-1).body.progress,55);
});
test('closing player invalidates pending favorite responses',async()=>{
  const f=fixture({delayFavorite:true});await f.player.open('A');f.video.onloadedmetadata();
  const pending=f.favorite.onclick();await f.tick();f.dialog.listeners.close();f.finishFavorite();await pending;
  assert.equal(f.player.current,null);
});

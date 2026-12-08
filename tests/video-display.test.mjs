import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {layoutRows} from '../public/image-layout.js';

function fixture({saved,width=1440,blocked=false}={}){
 const layouts=[],writes=[],sequence=[],buttons=['compact','comfortable','large'].map(density=>({dataset:{density},attributes:{},setAttribute(k,v){this.attributes[k]=v;}}));
 const thumb={style:{}},card={dataset:{ratio:'1.7778'},style:{},querySelector:()=>thumb},grid={querySelectorAll:()=>[card]};
 const source=readFileSync(new URL('../public/app.js',import.meta.url),'utf8').replace(/^import .*;\s*$/gm,'').split('const state=')[0];
 const screen={innerWidth:width};
 const context={document:{getElementById:id=>id==='video-grid'?grid:id==='video-density-controls'?{querySelectorAll:()=>buttons}:null},window:screen,localStorage:{getItem(){if(blocked)throw Error('blocked');return saved;},setItem(...args){if(blocked)throw Error('blocked');writes.push(args);}},stopPreview(){sequence.push('stop');},applyJustifiedLayout(node,options){sequence.push('layout');layouts.push(options);assert.equal(node,grid);card.style.aspectRatio=String(Math.min(4,Number(card.dataset.ratio)));return 1;}};
 runInNewContext(source+'\nthis.probe={relayout,syncCardRatio};',context);
 return {buttons,thumb,card,grid,layouts,writes,sequence,screen,...context.probe};
}

test('竖屏视频初始封面比例保持竖向，不取倒数转成横卡',()=>{
 const source=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
 const fn=source.slice(source.indexOf('function videoRatio(v){'),source.indexOf('const renderPagination='));
 const context={};runInNewContext(fn+'\nthis.ratio=videoRatio({width:180,height:320});',context);assert.equal(context.ratio,180/320);
});

test('视频卡片大小切换只重排同一批节点，并在重排前停止悬停预览',()=>{
 const f=fixture();f.relayout();const comfortable=f.layouts.at(-1).target;f.buttons[0].onclick();const compact=f.layouts.at(-1).target;f.buttons[2].onclick();const large=f.layouts.at(-1).target;
 assert.ok(compact<comfortable&&comfortable<large);assert.equal(f.grid.querySelectorAll()[0],f.card);assert.equal(f.buttons[2].attributes['aria-pressed'],'true');assert.equal(f.buttons[0].attributes['aria-pressed'],'false');assert.deepEqual(f.writes,[['yingku.videoDensity','compact'],['yingku.videoDensity','large']]);assert.deepEqual(f.sequence.slice(-2),['stop','layout']);
});

test('视频大小恢复有效偏好，非法值回退舒适，存储受限仍能切换',()=>{
 for(const [saved,expected] of [['compact','compact'],['large','large'],['oops','comfortable']]){const f=fixture({saved});assert.equal(f.buttons.find(b=>b.dataset.density===expected).attributes['aria-pressed'],'true');}
 const f=fixture({blocked:true});assert.doesNotThrow(()=>f.buttons[0].onclick());assert.equal(f.buttons[0].attributes['aria-pressed'],'true');
});

test('窄屏使用适合触控的卡片尺寸，窗口改变时继续使用所选大小',()=>{
 const f=fixture({width:390});f.buttons[0].onclick();const narrow=f.layouts.at(-1).target;assert.ok(narrow>=320);f.screen.innerWidth=1440;f.relayout();assert.ok(f.layouts.at(-1).target<narrow);
});

test('视频重排把实际封面比例同步到封面，保留横竖和全景排版上限',()=>{
 const f=fixture();for(const ratio of [16/9,9/16,1,12]){f.card.dataset.ratio=String(ratio);f.relayout();assert.equal(Number(f.thumb.style.aspectRatio),Math.min(4,ratio));}
});

test('封面晚到后立即修正数据和形状，无效尺寸不改写现有比例',()=>{
 const f=fixture(),image={naturalWidth:900,naturalHeight:1600,closest:()=>f.card};f.syncCardRatio(image);assert.equal(f.card.dataset.ratio,(900/1600).toFixed(4));assert.equal(Number(f.thumb.style.aspectRatio),Number(f.card.dataset.ratio));const ratio=f.card.dataset.ratio;image.naturalWidth=0;f.syncCardRatio(image);assert.equal(f.card.dataset.ratio,ratio);
});

test('舒适档竖屏封面不低于优化前的显示大小，大封面档进一步放大',()=>{
 const portraits=Array.from({length:16},(_,id)=>({id,ratio:9/16}));
 for(const [viewport,width] of [[1440,1104],[1024,763],[844,583],[390,350]]){
  const f=fixture({width:viewport});f.relayout();const options={width,minWidth:viewport<=900?160:144};
  const previous=layoutRows(portraits,{...options,target:420});
  const comfortable=layoutRows(portraits,{...options,...f.layouts.at(-1)});
  const widths=rows=>rows.flatMap(row=>row.items.map(item=>row.height*item.ratio));
  assert.ok(Math.min(...widths(comfortable))>=Math.min(...widths(previous))-.01,`viewport ${viewport}: 舒适档不能缩小竖屏封面`);
  f.buttons[2].onclick();const large=layoutRows(portraits,{...options,...f.layouts.at(-1)});
  assert.ok(Math.min(...widths(large))>=Math.min(...widths(comfortable))-.01);
  if(viewport>=1024)assert.ok(Math.min(...widths(large))>Math.min(...widths(comfortable))+10,'桌面大封面须有明显增大');
  assert.equal(comfortable.flatMap(row=>row.items).length,portraits.length);
 }
});

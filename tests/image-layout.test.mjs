import test from 'node:test';
import assert from 'node:assert/strict';
import {aspectOf,layoutRows,applyJustifiedLayout} from '../public/image-layout.js';

const sumWidth = row => row.items.reduce((total, entry) => total + entry.ratio * row.height, 0) + 14 * Math.max(0, row.items.length - 1);

test('aspectOf 用真实宽高，缺失或非法时退回 4:3',()=>{
  assert.equal(aspectOf(1600,900),1600/900);
  assert.equal(aspectOf(800,1600),0.5);
  assert.equal(aspectOf(0,100),4/3);
  assert.equal(aspectOf(undefined,100),4/3);
  assert.equal(aspectOf(NaN,100),4/3);
  assert.equal(aspectOf(-5,10),4/3);
  assert.equal(aspectOf('1200','800'),1.5);
});

test('完整行的宽度合计恰好等于容器宽度',()=>{
  const ratios=[3/2,2/3,4/3,3/4,1,16/9,3/2,2/3,4/3,1,3/4,16/9];
  for(const width of [1500,1200,900,600]){
    const rows=layoutRows(ratios.map(ratio=>({ratio})),{width,target:260,gap:14});
    // 最后一行的图片不足一行，允许它不铺满；其余行必须精确铺满
    rows.slice(0,-1).forEach((row,index)=>{
      assert.ok(Math.abs(sumWidth(row)-width)<0.6,`宽度 ${width} 的第 ${index} 行合计 ${sumWidth(row).toFixed(2)}`);
      assert.ok(row.height>0);
    });
  }
});

test('行宽不会超出容器：含超宽全景图、超高竖图与极端比例',()=>{
  const cases=[
    [3/2,2/3,4/3,3/4,1,16/9,5,2/3,4/3,1,1/4,16/9,3/2],
    [5,5,5,5,5],
    [12,3/2,3/2,3/2,12],
    [1/4,1/4,1/4,1/4],
    [12],
    [1/12],
    [3/2],
    [0,NaN,3/2]
  ];
  for(const width of [1500,1200,900,700,500,360,320]){
    for(const target of [270,225,190]){
      for(const ratios of cases){
        const rows=layoutRows(ratios.map(ratio=>({ratio})),{width,target,gap:14});
        for(const [index,row] of rows.entries()){
          const total=sumWidth(row);
          assert.ok(total<=width+0.6,`${width}/${target} 第 ${index} 行合计 ${total.toFixed(2)} 溢出`);
          assert.ok(row.items.length>=1);
        }
      }
    }
  }
});

test('末行受目标高度限制，单张竖图不会被拉成超高',()=>{
  const rows=layoutRows([{ratio:1/4}],{width:1476,target:270,gap:14});
  assert.equal(rows.length,1);
  assert.ok(rows[0].height<=270,'末行不应超过目标高度');
  const wide=layoutRows([{ratio:12}],{width:1476,target:270,gap:14});
  assert.ok(wide[0].height<=270,'超宽全景图的末行同样受限');
  assert.ok(sumWidth(wide[0])<=1476.6,'超宽全景图仍不得溢出容器');
});

// 回归：曾经把比例上限写成了下限（Math.max(0.35, ratio)），超宽全景图根本没被收窄，
// 于是行宽溢出、并且分行循环会反复推迟同一张图，把它静默丢掉（漏显示）。
test('任何极端比例下每张图片都恰好出现一次，不会漏显示',()=>{
  const ratios=[0,0.005,0.01,0.05,0.1,0.25,0.3,0.35,0.4,0.5,0.67,1,1.5,2,2.5,3,4,6,10,20,50,100,1000,Infinity,NaN,-5];
  const widths=[200,320,430,500,700,900,1200,1476,1920];
  const targets=[140,190,225,270,340,460];
  let seed=20240607;
  const rnd=()=>{seed=(seed*1103515245+12345)&0x7fffffff;return seed/0x7fffffff;};
  let checked=0;
  for(let trial=0;trial<3000;trial++){
    const total=1+Math.floor(rnd()*24),items=[];
    for(let i=0;i<total;i++)items.push({id:i,ratio:ratios[Math.floor(rnd()*ratios.length)]});
    const width=widths[Math.floor(rnd()*widths.length)];
    const target=targets[Math.floor(rnd()*targets.length)];
    const rows=layoutRows(items,{width,target,gap:14});
    const seen=new Map();
    for(const row of rows){
      for(const entry of row.items)seen.set(entry.id,(seen.get(entry.id)||0)+1);
      const rowWidth=sumWidth(row);
      assert.ok(rowWidth<=width+0.6,`行宽 ${rowWidth.toFixed(2)} 超出 ${width}`);
    }
    for(let i=0;i<total;i++)assert.equal(seen.get(i),1,`第 ${i} 张应恰好出现一次（width=${width} target=${target}）`);
    checked+=total;
  }
  assert.ok(checked>30000,`应检查足够多的图片，实际 ${checked}`);
});

test('超宽全景图按上限收窄，不会撑宽行也不会被丢掉',()=>{
  const rows=layoutRows([{ratio:0.35},{ratio:0.35},{ratio:4/3},{ratio:1.5},{ratio:1000}],{width:1476,target:140,gap:14});
  assert.equal(rows.length,1);
  const row=rows[0];
  assert.equal(row.items.length,5,'所有图片都应在行内，不能被丢掉');
  assert.ok(row.items.every(entry=>entry.ratio<=4+1e-9),'比例应被封顶在 4');
  assert.ok(sumWidth(row)<=1476+0.6,`行宽 ${sumWidth(row).toFixed(2)} 不应超出可用宽度`);
  // 单张全景图按封顶比例铺满一行
  const single=layoutRows([{ratio:50}],{width:900,target:225,gap:14});
  assert.equal(single.length,1);
  assert.equal(single[0].items.length,1);
  assert.ok(sumWidth(single[0])<=900.6,'单张全景图也不得溢出');
  assert.ok(single[0].height>0);
});

test('没有可用宽度时退化为按目标高度分行',()=>{
  const rows=layoutRows([{ratio:1},{ratio:1},{ratio:1},{ratio:1}],{width:0,target:200,gap:14});
  assert.equal(rows.length,2);
  assert.deepEqual(rows.map(row=>row.items.length),[3,1]);
  assert.deepEqual(rows.map(row=>row.height),[200,200]);
  assert.deepEqual(layoutRows([],{width:1000}),[]);
});

test('applyJustifiedLayout 把卡片按行分组并写入比例与裁切标记',()=>{
  const created=[];
  const card=(ratio)=>({dataset:{ratio:String(ratio)},style:{},set outerHTML(v){}});
  const rows=[];
  const makeRow=()=>{const row={className:'',style:{},children:[],append(...nodes){this.children.push(...nodes);}};rows.push(row);return row;};
  const container={
    clientWidth:900,
    ownerDocument:{
      createElement(tag){if(tag==='div')return makeRow();const el={value:'',value:''};created.push(el);return el;},
      createDocumentFragment(){return {children:[],append(...nodes){this.children.push(...nodes);}};}
    },
    querySelectorAll(){return cards;},
    replaceChildren(fragment){this.rows=rows;}
  };
  const cards=[card(3/2),card(1),card(2/3),card(1/2)];
  const count=applyJustifiedLayout(container,{target:225,gap:14});
  assert.ok(count>=1);
  assert.ok(rows.length>=1,'应生成行容器');
  assert.equal(rows.length,container.rows.length);
  for(const row of rows){
    assert.equal(row.className,'thumb-row');
    assert.match(row.style.height,/px$/);
    for(const child of row.children)assert.match(child.style.width,/px$/);
  }
  assert.equal(cards.every(c=>c.dataset.crop==='cover'||c.dataset.crop==='contain'),true);
});

test('applyJustifiedLayout 在缺少 DOM 能力时安静返回',()=>{
  assert.equal(applyJustifiedLayout(null),0);
  assert.equal(applyJustifiedLayout({clientWidth:100}),0);
  assert.equal(applyJustifiedLayout({clientWidth:100,ownerDocument:{},querySelectorAll(){return[];}}),0);
});


test('ordinary pairs fill a single row without counting the last ratio twice',()=>{
 for(const [ratios,width,height] of [[[1.5,1.5],400,128.67],[[2,2],500,121.5]]){
  const rows=layoutRows(ratios.map((ratio,id)=>({id,ratio})),{width,target:225,gap:14});
  assert.equal(rows.length,1);assert.equal(rows[0].height,height);assert.deepEqual(rows[0].items.map(i=>i.id),[0,1]);
 }
});

test('splitting a square before a panorama does not enlarge it to the full container height',()=>{
 const rows=layoutRows([{id:'a',ratio:1},{id:'b',ratio:12}],{width:900,target:225,gap:14});
 assert.deepEqual(rows.flatMap(r=>r.items.map(i=>i.id)),['a','b']);assert.ok(rows.every(r=>r.height<=225));
});

test('two DOM relayouts retain square and panoramic cards in their original order',()=>{
 const cards=[1,12].map((ratio,id)=>({id,dataset:{ratio:String(ratio)},style:{}}));
 const make=()=>({children:[],style:{},append(...items){this.children.push(...items);}});
 const container={clientWidth:900,children:cards,ownerDocument:{createElement:make,createDocumentFragment:make},
  querySelectorAll(){return this.children.flatMap(c=>c.dataset?[c]:c.children);},replaceChildren(f){this.children=f.children;}};
 for(let i=0;i<2;i++){
  applyJustifiedLayout(container,{target:225,gap:14});
  assert.deepEqual(container.querySelectorAll().map(c=>c.id),[0,1]);
  assert.ok(container.children.every(row=>parseFloat(row.style.height)<=225));
 }
});

test('可选最小卡片宽度让横竖混排保持可读，不溢出或丢项',()=>{
 for(const width of [280,350,804,1104])for(const target of [180,270,420,560]){
  const items=[.5625,1.7778,.5625,3,1,.6667,12,.5625].map((ratio,id)=>({ratio,id}));
  const rows=layoutRows(items,{width,target,gap:14,minWidth:160});
  assert.deepEqual(rows.flatMap(row=>row.items.map(item=>item.id)),items.map(item=>item.id));
  for(const row of rows){assert.ok(sumWidth(row)<=width+.6);for(const item of row.items)assert.ok(item.ratio*row.height>=159.9,`width=${width}, target=${target}, card=${item.ratio*row.height}`);}
 }
});

test('最小卡片宽度受容器约束，未指定时保持原排版结果',()=>{
 const items=[{ratio:.5},{ratio:2}];
 assert.deepEqual(layoutRows(items,{width:350,target:180}),layoutRows(items,{width:350,target:180,minWidth:0}));
 const rows=layoutRows(items,{width:100,target:180,minWidth:160});assert.equal(rows.length,2);assert.ok(rows.every(row=>row.items.length===1&&row.items[0].ratio*row.height<=100.1));
});

test('因最小宽度提前拆分的多卡行仍铺满，单张竖图不异常撑高',()=>{
 const rows=layoutRows([.625,1.5,1,2.125,.625,1.5].map(ratio=>({ratio})),{width:1104,target:270,gap:14,minWidth:144});
 assert.ok(Math.abs(sumWidth(rows[0])-1104)<.1);
 const single=layoutRows([{ratio:.5},{ratio:2}],{width:350,target:270,gap:14,minWidth:160});assert.ok(single[0].height<=320);
});

test('视频混排：成批横竖封面在可用宽度下逐行混合',()=>{
 const items=[...Array.from({length:6},(_,id)=>({id,ratio:16/9})),...Array.from({length:6},(_,id)=>({id:id+6,ratio:9/16}))];
 const rows=layoutRows(items,{width:1100,target:420,gap:14,minWidth:144,mixOrientation:true});
 for(const row of rows){assert.ok(row.items.some(x=>x.ratio<1));assert.ok(row.items.some(x=>x.ratio>=1));}
 assert.deepEqual(rows.flatMap(r=>r.items).map(x=>x.id).sort((a,b)=>a-b),items.map(x=>x.id));
});
test('视频混排：窄屏优先保留可读宽度，不强行缩小竖屏',()=>{
 const items=[{id:0,ratio:16/9},{id:1,ratio:9/16}];
 const rows=layoutRows(items,{width:350,target:420,gap:14,minWidth:160,mixOrientation:true});
 assert.equal(rows.length,2);for(const row of rows)assert.ok(row.items[0].ratio*row.height>=159.9);
});
test('视频混排：比例极端、方向不足时不丢卡片且不溢出',()=>{
 for(const width of [320,600,1100,1700])for(const target of [180,420,560]){
 const items=[0.01,0.5,0.56,1,1.78,4,1000,NaN,Infinity,0,1.78,1.78].map((ratio,id)=>({ratio,id}));
 const rows=layoutRows(items,{width,target,gap:14,minWidth:144,mixOrientation:true});
 assert.deepEqual(rows.flatMap(r=>r.items).map(x=>x.id).sort((a,b)=>a-b),items.map(x=>x.id));
 for(const row of rows){assert.ok(sumWidth(row)<=width+0.6);assert.ok(Number.isFinite(row.height)&&row.height>0);}
 }
});

test('视频混排：宽桌面逐张竖屏不小于同页原排版尺寸',()=>{
 const items=[...Array.from({length:6},(_,id)=>({id,ratio:16/9})),...Array.from({length:6},(_,id)=>({id:id+6,ratio:9/16}))];
 for(const width of [1100,1582,1606]){
 const options={width,target:420,gap:14,minWidth:144};
 const sizes=new Map(layoutRows(items,options).flatMap(row=>row.items.map(item=>[item.id,row.height])));
 for(const row of layoutRows(items,{...options,mixOrientation:true}))for(const item of row.items)if(item.ratio<1)assert.ok(row.height>=sizes.get(item.id)-0.01,`竖屏${item.id}缩小：${sizes.get(item.id)}变${row.height}`);
 }
});

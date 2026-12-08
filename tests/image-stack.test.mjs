import test from 'node:test';
import assert from 'node:assert/strict';
import {stackGeometry} from '../public/image-stack.js';

const stage={width:1584,height:820};

test('缺少尺寸时返回空，交由调用方回退',()=>{
  assert.equal(stackGeometry({width:0,height:820},{width:100,height:50}),null);
  assert.equal(stackGeometry(stage,{width:0,height:0}),null);
  assert.equal(stackGeometry(null,null),null);
  assert.equal(stackGeometry(stage,{width:-5,height:10}),null);
});

test('主图同时受宽度与高度约束，整体叠加区不会超出可用区域',()=>{
  for(const [width,height] of [[3200,2133],[2133,3200],[4000,400],[1000,1000],[6000,900],[800,5200]]){
    const g=stackGeometry(stage,{width,height});
    assert.ok(g,'应算出几何');
    const deckLeft=g.previous.left-g.previous.width/2;
    const deckRight=g.next.left+g.next.width/2;
    assert.ok(deckRight-deckLeft<=stage.width+0.5,`比例 ${width}x${height} 叠加区过宽`);
    assert.ok(g.main.height<=stage.height+0.5,'主图不应超出可用高度');
    // 主图比例必须与原图一致，否则会被拉伸
    assert.ok(Math.abs(g.main.width/g.main.height-width/height)<1e-6,'主图应保持原图比例');
  }
});

test('前后卡片叠在主图两侧，可见部分在两侧、其余压在主图之下',()=>{
  const g=stackGeometry(stage,{width:3200,height:2133});
  const mainLeft=-g.main.width/2, mainRight=g.main.width/2;
  const previousOuter=g.previous.left-g.previous.width/2;
  const nextOuter=g.next.left+g.next.width/2;
  // 外缘越过主图外缘（露出的部分）
  assert.ok(previousOuter<mainLeft,'上一张应向左露出');
  assert.ok(nextOuter>mainRight,'下一张应向右露出');
  // 内缘仍在主图之下，说明有一部分被主图盖住
  assert.ok(g.previous.left+g.previous.width/2<mainRight,'上一张应有一部分压在主图之下');
  assert.ok(g.next.left-g.next.width/2>mainLeft,'下一张应有一部分压在主图之下');
  // 左右对称
  assert.ok(Math.abs(g.previous.left+g.next.left)<1e-9,'左右偏移应对称');
  assert.ok(Math.abs(g.previous.width-g.next.width)<1e-9);
});

test('两侧至少露出六成内容，保留轻微重叠',()=>{
 for(const width of [390,844,1584]){
  const g=stackGeometry({width,height:820},{width:3200,height:2133});
  for(const [direction,card] of [['previous',g.previous],['next',g.next]]){
   const exposed=Math.abs(card.left)+card.width/2-g.main.width/2;
   assert.ok(exposed/card.width>=0.6-1e-6,`侧图应至少露出六成，实际 ${exposed/card.width}`);
   assert.ok(exposed<card.width,'保留少量重叠');
  }
 }
});

test('叠加尺寸随图片比例变化：竖构图更高更窄，横构图更宽更扁',()=>{
  const square={width:1000,height:1000};
  const landscape=stackGeometry(square,{width:3200,height:2133});
  const portrait=stackGeometry(square,{width:2133,height:3200});
  const panorama=stackGeometry(square,{width:6000,height:900});
  assert.ok(portrait.main.height>landscape.main.height,'竖图主图更高');
  assert.ok(landscape.main.width>landscape.main.height,'横图更宽');
  assert.ok(portrait.main.height>portrait.main.width,'竖图更高');
  assert.ok(panorama.main.height<landscape.main.height,'全景主图更扁');
  assert.ok(portrait.next.height>landscape.next.height,'竖图卡片更高');
  assert.ok(panorama.next.height<landscape.next.height,'全景卡片更扁');
  for(const g of [landscape,portrait,panorama]){
    assert.ok(g.main.width<=square.width*0.92+0.5&&g.main.height<=square.height*0.92+0.5,'主图不得超出可用区域');
  }
});

test('几何随可用区域缩放，窗口变化时按同一比例收敛',()=>{
  const big=stackGeometry({width:1584,height:820},{width:3200,height:2133});
  const small=stackGeometry({width:792,height:410},{width:3200,height:2133});
  assert.ok(big.main.width>small.main.width,'小窗口主图更小');
  assert.ok(Math.abs(big.main.width/big.main.height-small.main.width/small.main.height)<1e-9,'比例保持不变');
});

test('margin 会被夹在合理区间，不产生负尺寸',()=>{
  for(const margin of [-1,0,0.04,0.5,2]){
    const g=stackGeometry(stage,{width:3200,height:2133},{margin});
    assert.ok(g.main.width>0&&g.main.height>0,`margin ${margin} 应得到正尺寸`);
  }
});

test('混合横竖图按相邻图片各自比例排版，完整放入并位于视口内',()=>{
 for(const [width,height] of [[1440,900],[390,844],[844,390]]){
  for(const main of [{width:3200,height:2000},{width:800,height:2000},{width:1200,height:100}]){
   const previous={width:800,height:2000},next={width:1200,height:100};
   const g=stackGeometry({width,height},main,{previous,next});
   assert.ok(Math.abs(g.previous.width/g.previous.height-previous.width/previous.height)<1e-8);
   assert.ok(Math.abs(g.next.width/g.next.height-next.width/next.height)<1e-8);
   for(const card of [g.previous,g.next]){
    assert.ok(Math.abs(card.left)+card.width/2<=width/2+1e-6);
    assert.ok(card.height<=height);
    const exposed=Math.abs(card.left)+card.width/2-g.main.width/2;
    assert.ok(exposed/card.width>=.6-1e-6);
   }
  }
 }
});
test('主图不放大超过原始尺寸，缺少一侧时不占位',()=>{
 const g=stackGeometry({width:1440,height:900},{width:100,height:100},{previous:null,next:{width:800,height:2000}});
 assert.equal(g.previous,null);assert.ok(g.main.width<=100&&g.main.height<=100);
 assert.ok(Math.abs(g.next.width/g.next.height-.4)<1e-8);
});
test('异常非有限尺寸拒绝，邻图未知尺寸回退且不产生非法几何',()=>{
 assert.equal(stackGeometry({width:Infinity,height:900},{width:100,height:100}),null);
 assert.equal(stackGeometry({width:1440,height:900},{width:100,height:NaN}),null);
 const g=stackGeometry({width:1440,height:900},{width:3200,height:2000},{previous:{width:NaN,height:100},next:{width:0,height:10}});
 for(const card of [g.previous,g.next])assert.ok(Number.isFinite(card.width)&&card.width>0&&Number.isFinite(card.left));
});

test('桌面叠放优先保留主图面积，主图占满中央视觉焦点',()=>{
 const g=stackGeometry({width:1584,height:820},{width:3200,height:2133});
 assert.ok(g.main.width/1584>=0.55,`主图应占据至少 55% 容器宽度，实际 ${(g.main.width/1584*100).toFixed(1)}%`);
 assert.ok(g.main.height>g.next.height,'主图应明显高于两侧卡片');
});

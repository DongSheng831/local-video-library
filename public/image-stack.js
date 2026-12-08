// 居中主图与两侧轻叠放卡片：各自保持原比例，优先露出侧图内容。
// 坐标以主图中心为原点；缺失的邻图用 null 表示，不额外预载原图。
const positive=value=>Number.isFinite(Number(value))&&Number(value)>0?Number(value):0;

export function stackGeometry(stage,image,{margin=.04,previous,next}={}){
  const width=positive(stage?.width),height=positive(stage?.height);
  const naturalWidth=positive(image?.width),naturalHeight=positive(image?.height);
  if(!width||!height||!naturalWidth||!naturalHeight)return null;
  const ratio=naturalWidth/naturalHeight;
  if(!Number.isFinite(ratio)||ratio<=0)return null;
  const inset=Number.isFinite(Number(margin))?Math.min(.3,Math.max(0,Number(margin))):.04;
  const usableWidth=width*(1-inset*2),usableHeight=height*(1-inset*2);
  // 窄屏允许稍多重叠以保留主图大小，仍保证侧图至少六成可见。
  const overlapFraction=width<=600?.38:.32;
  function card(row,mainHeight){
    if(row===null)return null;
    const w=positive(row?.width),h=positive(row?.height),known=w&&h;
    const aspect=known?w/h:ratio;
    const cardHeight=Math.min(mainHeight*.72,usableWidth*.22/aspect,known?h:Infinity);
    return {width:cardHeight*aspect,height:cardHeight};
  }
  function measure(mainHeight){
    const mainWidth=mainHeight*ratio;
    function placed(row,direction){
      const size=card(row,mainHeight);if(!size)return null;
      const overlap=Math.min(size.width*overlapFraction,mainWidth*.22);
      return {...size,left:direction*(mainWidth/2+size.width/2-overlap),top:0};
    }
    return {main:{width:mainWidth,height:mainHeight},previous:placed(previous,-1),next:placed(next,1)};
  }
  function fits(g){
    return g.main.width<=usableWidth&&[g.previous,g.next].every(c=>!c||Math.abs(c.left)+c.width/2<=usableWidth/2);
  }
  // 主图中心不偏移；横竖混排时分别约束左右边界，避免宽侧图越出一侧。
  let low=0,high=Math.min(usableHeight,naturalHeight,naturalWidth/ratio);
  for(let i=0;i<40;i++){
    const mid=(low+high)/2;
    if(fits(measure(mid)))low=mid;else high=mid;
  }
  return measure(low);
}

// 图片库的「对齐行」排版：每张图片保持自己的宽高比，不做裁剪，并尽量铺满可用宽度。
// 与常见的等高网格相比，照片能显示得更大，横构图和竖构图都完整可见。
// layoutRows 是纯函数，便于测试；applyJustifiedLayout 负责把它落到 DOM 上。

const DEFAULT_RATIO = 4 / 3;
// 超宽全景图按这个最宽比例参与排版：一张 1000:1 的全景若按真实比例参与，
// 它单独一行也会要求「1000 × 行高」的宽度，行高被迫压到极小、行宽还会溢出容器，
// 甚至让分行循环反复推迟同一张图。按 4:1 封顶后，宽度合计始终不超过可用宽度。
const MAX_RATIO = 4;

// 只做取整：不设最小行高，否则会与「行宽恰好等于容器宽度」的计算相互矛盾
function clampHeight(value) {
  return Math.max(0.01, Math.round(Number(value) * 100) / 100);
}

export function aspectOf(width, height) {
  const w = Number(width);
  const h = Number(height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return DEFAULT_RATIO;
  return w / h;
}

// items: [{ratio}]；返回 [{items:[...], height}]，height 是该行图片统一的高度。
// 完整行的高度由「铺满可用宽度」反推，因此每行宽度合计恰好等于容器宽度。
// 超宽全景图按 MAX_RATIO 封顶参与排版；极窄竖图保持原比例（它只影响行高，不会撑宽行）。
// 这个封顶必须存在：按真实比例参与时，单张 1000:1 的全景会要求「1000 × 行高」的宽度，
// 导致行宽溢出、并且分行循环会反复推迟同一张图而把它丢掉。
export function layoutRows(items, { width = 0, target = 260, gap = 14, minWidth = 0, mixOrientation = false } = {}) {
  const list = Array.isArray(items) ? items.filter(Boolean) : [];
  if (!list.length) return [];
  const usable = Number(width) > 0 && Number.isFinite(Number(width)) ? Number(width) : 0;
  const spacing = Math.max(0, Number(gap) || 0);
  const desired = Math.max(1, Number(target) || 260);
  // 视频资料和操作需要可读宽度；默认0保持图片库原有行为。
  const minimum = Number.isFinite(Number(minWidth)) ? Math.min(usable,Math.max(0,Number(minWidth))) : 0;
  // 统一入口：非有限、非正数的比例一律按默认比例处理，避免 Infinity/NaN 传进行高计算
  const naturalOf = value => {
    const ratio = Number(value);
    return Number.isFinite(ratio) && ratio > 0 ? ratio : DEFAULT_RATIO;
  };
  const effective = value => Math.min(MAX_RATIO, naturalOf(value));
  const decorate = item => ({ ...item, ratio: effective(item?.ratio) });

  // 没有可用宽度时退化为按目标高度分行，仅用于首帧渲染
  if (usable <= spacing) {
    const rows = [];
    for (let i = 0; i < list.length; i += 3) {
      rows.push({ items: list.slice(i, i + 3).map(decorate), height: desired, clamp: false });
    }
    return rows;
  }

  if (mixOrientation) {
    // 使用同页原排版作尺寸下限；混排不能把竖屏卡片压得比原来更小。
    const portraitHeights=new Map();
    const baseline=layoutRows(list.map((item,index)=>({...item,layoutIndex:index})),{width:usable,target:desired,gap:spacing,minWidth:minimum});
    for(const row of baseline)for(const entry of row.items)if(naturalOf(entry.ratio)<1)portraitHeights.set(list[entry.layoutIndex],row.height);
    const queues=[[],[]];
    list.forEach((item,index)=>queues[naturalOf(item.ratio)<1?0:1].push({item,index}));
    const mixed=[];
    const heightOf=entries=>Math.max(0.01,(usable-spacing*(entries.length-1))/entries.reduce((sum,x)=>sum+effective(x.ratio),0));
    const fits=entries=>usable>spacing*(entries.length-1)&&heightOf(entries)*Math.min(...entries.map(x=>effective(x.ratio)))>=minimum&&heightOf(entries)>=120&&entries.every(x=>heightOf(entries)>= (portraitHeights.get(x)||0));
    const pushRow=entries=>mixed.push({items:entries.map(decorate),height:clampHeight(heightOf(entries)),clamp:entries.some(x=>naturalOf(x.ratio)>MAX_RATIO)});
    while(queues[0].length&&queues[1].length){
      const first=queues[0][0].index<queues[1][0].index?0:1,other=1-first;
      const pair=[queues[first][0].item,queues[other][0].item];
      if(!fits(pair)){
        const item=queues[first].shift().item;
        const single=layoutRows([item],{width:usable,target:desired,gap:spacing,minWidth:minimum});
        if(single[0].height<(portraitHeights.get(item)||0)-0.01)return layoutRows(list,{width:usable,target:desired,gap:spacing,minWidth:minimum});
        mixed.push(...single);
        continue;
      }
      queues[first].shift();queues[other].shift();
      const entries=pair;
      while(heightOf(entries)>desired){
        // 优先消耗较多的一种；两种数量相同时成对补入，给后续行保留混排机会。
        const a=queues[0].length,b=queues[1].length;
        if(!a&&!b)break;
        const choices=a===b?[0,1]:[a>b?0:1];
        if(choices.some(q=>!queues[q].length))break;
        const extra=choices.map(q=>queues[q][0].item);
        if(!fits([...entries,...extra]))break;
        choices.forEach(q=>entries.push(queues[q].shift().item));
      }
      pushRow(entries);
    }
    const rest=[...queues[0],...queues[1]].sort((a,b)=>a.index-b.index).map(x=>x.item);
    const remaining=layoutRows(rest.map((item,index)=>({...item,mixedIndex:index})),{width:usable,target:desired,gap:spacing,minWidth:minimum});
    // 余项无法保持原尺寸时，整页回到原排版，尺寸要求优先。
    for(const row of remaining)for(const entry of row.items){
      if(row.height<(portraitHeights.get(rest[entry.mixedIndex])||0)-0.01)return layoutRows(list,{width:usable,target:desired,gap:spacing,minWidth:minimum});
      delete entry.mixedIndex;
    }
    mixed.push(...remaining);
    return mixed;
  }

  const rows = [];
  let current = [];
  let rawSum = 0;        // 自然比例之和：用来判断行内是否有被收窄的超宽图
  let ratioSum = 0;      // 实际使用的比例之和（收窄后）：行高与卡片宽度都由它推出
  const reset = () => { current = []; rawSum = 0; ratioSum = 0; };
  // 行高由「铺满可用宽度」反推，并保证最宽的一张卡本身也不超过可用宽度
  // （后者用于极端全景图：取整后不会再比容器宽出几个像素）。
  const fitHeight = entries => {
    const available = Math.max(1, usable - spacing * Math.max(0, entries.length - 1));
    const ideal = available / ratioSum;
    const widest = available / Math.max(...entries.map(entry => effective(entry?.ratio)));
    return Math.min(ideal, widest);
  };
  // 宽图太多时整行会被压得过矮。此时把最后一张留到下一行，
  // 但必须保证它下一轮一定会被提交，否则这张图会被静默丢弃。
  const tooFlat = (entries, synthetic) => {
    const gaps = spacing * Math.max(0, entries.length - 1);
    const available = Math.max(1, usable - gaps);
    if (entries.length < 2 || available / ratioSum >= 120) return false;
    // 只看这一张是否仍然会被压得过矮；若它单独一行也不够高，就别再往后推了，直接提交
    const alone = available / Math.max(1, synthetic);
    return alone >= 60;
  };
  // 完整行：按铺满可用宽度反推行高，宽度合计恰好等于容器宽度
  const flushFull = () => {
    rows.push({
      items: current.map(decorate),
      height: clampHeight(fitHeight(current)),
      clamp: ratioSum < rawSum
    });
    reset();
  };
  // 末行：不铺满，并限制在目标高度内，避免最后一张被放得过大
  const flushLast = () => {
    rows.push({
      items: current.map(decorate),
      height: clampHeight(Math.min(Math.max(desired,minimum/Math.min(...current.map(item=>effective(item.ratio)))), fitHeight(current))),
      clamp: ratioSum < rawSum
    });
    reset();
  };

  for (const item of list) {
    const raw = naturalOf(item?.ratio);
    const synthetic = effective(raw);
    // 若上一轮把这张留到了下一行，它现在就是新一行的第一张
    current.push(item);
    rawSum += raw;
    ratioSum += synthetic;
    const gaps = spacing * Math.max(0, current.length - 1);
    if(minimum&&current.length>1&&fitHeight(current)*Math.min(...current.map(entry=>effective(entry.ratio)))<minimum){
      current.pop();rawSum-=raw;ratioSum-=synthetic;
      if(current.length>1)flushFull();else flushLast();
      current=[item];rawSum=raw;ratioSum=synthetic;continue;
    }
    if (ratioSum * desired + gaps < usable) continue;
    if (tooFlat(current, synthetic)) {
      // 把最后一张拿出来留给下一行：先提交前面的部分，再以这张重新开一行
      current.pop();
      rawSum -= raw;
      ratioSum -= synthetic;
      flushLast();
      current = [item];
      rawSum = raw;
      ratioSum = synthetic;
    } else {
      flushFull();
    }
  }
  if (current.length) flushLast();
  return rows;
}

// 把每张卡片按行分组并设置行高；宽高由行高与自身比例算出，整行刚好铺满宽度。
export function applyJustifiedLayout(container, { target = 260, gap = 14, minWidth = 0, mixOrientation = false } = {}) {
  if (!container) return 0;
  const doc = container.ownerDocument;
  if (typeof doc?.createElement !== 'function' || typeof doc?.createDocumentFragment !== 'function') return 0;
  const cards = typeof container.querySelectorAll === 'function' ? [...container.querySelectorAll('[data-ratio]')] : [];
  if (!cards.length) return 0;
  // 混排后重排仍从接口原顺序开始，窗口变化和封面加载不会反复打乱卡片。
  if(mixOrientation)cards.sort((a,b)=>Number(a.dataset.layoutOrder||0)-Number(b.dataset.layoutOrder||0));
  const width = container.clientWidth || 0;
  const rows = layoutRows(cards.map(card => ({
    ratio: Number(card.dataset.ratio) || DEFAULT_RATIO,
    card
  })), { width, target, gap, minWidth, mixOrientation });

  const fragment = doc.createDocumentFragment();
  for (const row of rows) {
    const rowElement = doc.createElement('div');
    rowElement.className = 'thumb-row';
    rowElement.style.height = `${row.height}px`;
    rowElement.style.gap = `${gap}px`;
    for (const entry of row.items) {
      entry.card.style.width = `${entry.ratio * row.height}px`;
      // 行高已由算法算出。这里再写上比例，卡片内部用百分比高度的子元素（视频卡片的缩略图）
      // 才能拿到确定的高度，不会被压成 0。
      entry.card.style.aspectRatio = String(entry.ratio);
      // 超宽全景图被收窄排版时裁切显示，保证行内宽度合计不出现缺口
      entry.card.dataset.crop = row.clamp ? 'cover' : 'contain';
      rowElement.append(entry.card);
    }
    fragment.append(rowElement);
  }
  container.replaceChildren(fragment);
  return rows.length;
}

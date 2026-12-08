// 分页控件：既可点选页码（可选页面分页），也可输入页码跳转（可输入跳转页面分页）。
// buildPageList 是纯函数，便于测试；renderPagination 只负责把标记交给调用方。

// 首页、末页始终可见，当前页两侧各保留 sibling 个页码，其余折叠为 null。
export function buildPageList(current, total, sibling = 2) {
  const pages = Math.max(1, Math.floor(Number(total) || 1));
  const active = Math.min(pages, Math.max(1, Math.floor(Number(current) || 1)));
  if (pages <= 5) {
    const all = [];
    for (let i = 1; i <= pages; i += 1) all.push(i);
    return all;
  }
  const span = Math.max(0, Math.floor(Number(sibling) || 0));
  const left = Math.max(2, active - span);
  const right = Math.min(pages - 1, active + span);
  const list = [1];
  if (left > 2) list.push(null);
  for (let i = left; i <= right; i += 1) list.push(i);
  if (right < pages - 1) list.push(null);
  list.push(pages);
  return list;
}

function classes(value, extra = '') {
  return [value, extra].filter(Boolean).join(' ');
}

// 控件结构固定，供 app.js 渲染、也便于以后图片库复用。
export function createPaginationRenderer({className = 'pagination'} = {}) {
  return function render({ current = 1, total = 1, page, pages, sibling = 2 } = {}) {
    const currentPage = Math.max(1, Math.floor(Number(page ?? current) || 1));
    const totalPages = Math.max(1, Math.floor(Number(pages ?? total) || 1));
    const links = buildPageList(currentPage, totalPages, sibling).map(number => number === null
      ? `<span class="${classes(`${className}-gap`)}" aria-hidden="true">…</span>`
      : `<button type="button" class="${classes(`${className}-page`, number === currentPage ? 'active' : '')}" data-page="${number}"${number === currentPage ? ' aria-current="page"' : ''} aria-label="第 ${number} 页">${number}</button>`).join('');
    const prevButton = `<button type="button" class="${classes(`${className}-nav`, `${className}-prev`)}"${currentPage > 1 ? ` data-page="${currentPage - 1}"` : ' disabled'} aria-label="上一页" title="上一页（[）">上一页</button>`;
    const nextButton = `<button type="button" class="${classes(`${className}-nav`, `${className}-next`)}"${currentPage < totalPages ? ` data-page="${currentPage + 1}"` : ' disabled'} aria-label="下一页" title="下一页（]）">下一页</button>`;
    return `${prevButton}<div class="${classes(`${className}-pages`)}">${links}</div>${nextButton}`
      + `<form class="${classes(`${className}-jump`)}" novalidate><label class="sr-only" for="pagination-jump-input">跳转到第几页</label>`
      + `<input id="pagination-jump-input" class="${classes(`${className}-jump-input`)}" type="text" inputmode="numeric" pattern="[0-9]*" autocomplete="off" value="${currentPage}" aria-label="跳转到第几页" title="输入页码后按回车跳转">`
      + `<button type="submit" class="${classes(`${className}-go`)}" aria-label="跳转到输入的页">跳转</button></form>`
      + `<span class="${classes(`${className}-meta`)}">${currentPage} / ${totalPages} 页</span>`;
  };
}

// 视频标签编辑器：已用过的标签可点选（可点即加），也能自己写新标签；
// 新标签随视频一起保存，保存后进入候选列表（由服务端「已有标签」清单带回）。

export const MAX_TAG_LENGTH = 40;

// 支持中英文逗号、顿号、分号、竖线和换行分隔，与输入框原来的「以逗号分隔」习惯一致。
const SEPARATOR = /[,，、;；|\n\r\t]+/;

export function parseTagInput(value) {
  return String(value ?? '')
    .split(SEPARATOR)
    .map(tag => tag.trim())
    .filter(Boolean)
    .map(tag => tag.slice(0, MAX_TAG_LENGTH));
}

// 按首次出现顺序合并，忽略大小写去重，保持已选顺序稳定。
export function mergeTags(...lists) {
  const seen = new Set();
  const result = [];
  for (const list of lists) {
    for (const tag of list || []) {
      const clean = typeof tag === 'string' ? tag.trim() : '';
      if (!clean) continue;
      const key = clean.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(clean.slice(0, MAX_TAG_LENGTH));
    }
  }
  return result;
}

// 候选 = 已有标签清单，过滤掉已选中的，按使用次数排序。
export function suggestedTags(library, selected) {
  const chosen = new Set((selected || []).filter(tag => typeof tag === 'string' && tag.trim()).map(tag => tag.trim().toLowerCase()));
  return (library || [])
    .map(entry => (typeof entry === 'string' ? { tag: entry, count: 0 } : entry))
    .filter(entry => entry && typeof entry.tag === 'string' && entry.tag.trim() && !chosen.has(entry.tag.trim().toLowerCase()))
    .sort((a, b) => (b.count || 0) - (a.count || 0));
}

// 点选用的显示文字；候选很多时由调用方截断。
export function tagLabel(entry) {
  if (typeof entry === 'string') return entry;
  const count = Number(entry?.count) || 0;
  return count > 0 ? `${entry.tag} (${count})` : String(entry?.tag ?? '');
}

// 把候选写入 <datalist>，这样在输入框里打字也能直接联想已有标签。
export function fillTagSuggestions(datalist, entries, limit = 200) {
  if (!datalist) return 0;
  const values = (entries || []).slice(0, limit)
    .map(entry => (typeof entry === 'string' ? entry : String(entry?.tag ?? '')).trim())
    .filter(Boolean);
  // 优先用元素自己的 document，便于在没有全局 document 的环境（如测试）里也能工作
  const doc = datalist.ownerDocument || globalThis.document;
  datalist.replaceChildren();
  if (!doc?.createElement) {
    // 退路：至少让联想内容存在，不至于整段脚本因为这里报错而停住
    datalist.innerHTML = values.map(value => `<option value="${value.replace(/"/g, '&quot;')}"></option>`).join('');
    return values.length;
  }
  const options = values.map(value => {
    const option = doc.createElement('option');
    option.value = value;
    return option;
  });
  datalist.append(...options);
  return options.length;
}

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {buildPageList,createPaginationRenderer} from '../public/pagination.js';

const render=createPaginationRenderer();

test('small page counts list every page',()=>{
  assert.deepEqual(buildPageList(1,1),[1]);
  assert.deepEqual(buildPageList(2,5),[1,2,3,4,5]);
});

test('page list keeps first, last, neighbours and folds the rest',()=>{
  assert.deepEqual(buildPageList(1,20),[1,2,3,null,20]);
  assert.deepEqual(buildPageList(10,20),[1,null,8,9,10,11,12,null,20]);
  assert.deepEqual(buildPageList(20,20),[1,null,18,19,20]);
  assert.deepEqual(buildPageList(2,20),[1,2,3,4,null,20]);
  assert.deepEqual(buildPageList(1,20,0),[1,null,20]);
});

test('page list clamps out-of-range and malformed input',()=>{
  assert.deepEqual(buildPageList(0,10),buildPageList(1,10));
  assert.deepEqual(buildPageList(99,10),buildPageList(10,10));
  assert.deepEqual(buildPageList(undefined,10),buildPageList(1,10));
  assert.deepEqual(buildPageList(1,0),[1]);
});

test('renderer exposes selectable page buttons with the current page marked',()=>{
  const markup=render({page:11,pages:20});
  assert.match(markup,/class="pagination-pages"/);
  assert.match(markup,/data-page="9"/);
  assert.match(markup,/<button[^>]*class="pagination-page active"[^>]*data-page="11"[^>]*aria-current="page"/);
  assert.match(markup,/data-page="20"/);
  assert.match(markup,/class="pagination-gap"[^>]*>…</);
  assert.equal((markup.match(/aria-current="page"/g)||[]).length,1);
});

test('renderer exposes a jump input and submit control bound to the current page',()=>{
  const markup=render({page:4,pages:9});
  assert.match(markup,/class="pagination-jump"/);
  assert.match(markup,/<form[^>]*novalidate/);
  assert.match(markup,/id="pagination-jump-input"/);
  assert.match(markup,/inputmode="numeric"/);
  assert.match(markup,/value="4"/);
  assert.match(markup,/type="submit"/);
});

test('renderer always renders a usable control even for a single page',()=>{
  const markup=render({page:1,pages:1});
  assert.match(markup,/data-page="1"/);
  assert.match(markup,/>1 \/ 1 页</);
  assert.equal(/data-page="0"/.test(markup),false);
  assert.equal(/data-page="2"/.test(markup),false);
});

test('video app wires page buttons and the jump form to the shared pager',()=>{
  const source=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
  assert.match(source,/import \{createPaginationRenderer\} from '\.\/pagination\.js'/);
  assert.match(source,/renderPagination\(\{page:state\.page,pages:result\.pages\}\)/);
  assert.match(source,/\$\('pagination'\)\.onclick=[^;]*\[data-page\]/);
  assert.match(source,/\$\('pagination'\)\.onsubmit=/);
  assert.match(source,/await goToPage\(typed\)/);
  assert.match(source,/state\.page=target;state\.selected\.clear\(\)/);
});

// 未被服务器登记的静态文件会落到会话校验，前端只能拿到 401，整个页面随即加载失败。
// 这里从源码推导“谁被引用、谁被提供”，避免以后再漏登记新模块。
test('every module imported by the frontend is served by the server asset map',()=>{
  const publicDir=new URL('../public/',import.meta.url);
  const serverSource=readFileSync(new URL('../src/server.mjs',import.meta.url),'utf8');
  // 同时匹配对象字面量里的 '/x.js':'x.js' 和 assets['/x.js']='x.js' 两种登记写法。
  const served=new Set([...serverSource.matchAll(/['"]\/([A-Za-z0-9_.-]+\.(?:js|css|svg|html))['"]\s*:\s*['"][^'"]+['"]/g)].map(m=>m[1]));
  for(const m of serverSource.matchAll(/assets\[\s*'\/([A-Za-z0-9_.-]+\.(?:js|css|svg|html))'\s*\]\s*=/g))served.add(m[1]);
  assert.ok(served.has('app.js'),'服务器应登记 app.js');
  const referenced=new Set();
  for(const name of readdirSync(publicDir)){
    if(!name.endsWith('.js'))continue;
    const source=readFileSync(new URL(name,publicDir),'utf8');
    for(const m of source.matchAll(/(?:from\s*|import\(\s*)'\.\/([A-Za-z0-9_.-]+\.js)'/g))referenced.add(m[1]);
  }
  assert.ok(referenced.has('pagination.js'),'应能解析出 app.js 对 pagination.js 的引用');
  const missing=[...referenced].filter(name=>!served.has(name));
  assert.deepEqual(missing,[],`服务器未提供的前端模块：${missing.join('、')}`);
});


import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {acquireLock} from '../src/instance.mjs';

function fixture(t){const dir=mkdtempSync(join(tmpdir(),'video-lock-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));return join(dir,'service.lock');}
test('corrupt lock is recovered when there is no healthy application',async t=>{
  const path=fixture(t);writeFileSync(path,'{');
  const result=await acquireLock(path,{pid:123,instance:'new',startedAt:500},{health:async()=>null,isOwnerAlive:()=>false});
  assert.equal(result.acquired,true);assert.equal(JSON.parse(readFileSync(path,'utf8')).instance,'new');
});
test('reused process id does not prevent a fresh application from starting',async t=>{
  const path=fixture(t);writeFileSync(path,JSON.stringify({pid:123,instance:'old',startedAt:1}));
  const result=await acquireLock(path,{pid:456,instance:'new',startedAt:500},{health:async()=>null,isOwnerAlive:()=>false});
  assert.equal(result.acquired,true);
});
test('matching healthy application is reused and a foreign occupied port is rejected',async t=>{
  const path=fixture(t);const owner={pid:123,instance:'old',startedAt:1};writeFileSync(path,JSON.stringify(owner));
  const result=await acquireLock(path,{pid:456,instance:'new',startedAt:500},{health:async()=>({app:'local-video-library',instance:'old'})});
  assert.equal(result.acquired,false);assert.equal(JSON.parse(readFileSync(path,'utf8')).instance,'old');
  await assert.rejects(()=>acquireLock(path,{pid:456,instance:'new',startedAt:500},{health:async()=>({app:'other',instance:'different'})}),/端口/);
});
test('旧锁回收时两个维护者或服务与维护者不能同时取得锁',async t=>{
  const path=fixture(t);writeFileSync(path,JSON.stringify({pid:123,instance:'old',startedAt:1}));
  let release;const health=new Promise(resolve=>{release=resolve;});
  const first=acquireLock(path,{pid:456,instance:'maintenance',startedAt:500},{health:()=>health,isOwnerAlive:()=>false});
  await assert.rejects(()=>acquireLock(path,{pid:789,instance:'service',startedAt:500},{health:async()=>null,isOwnerAlive:()=>false}),/正在获取/);
  release(null);assert.equal((await first).acquired,true);assert.equal(JSON.parse(readFileSync(path,'utf8')).instance,'maintenance');
});
test('仲裁锁异常遗留时拒绝猜测回收',async t=>{
  const path=fixture(t);writeFileSync(`${path}.claim`,'stale-or-live');
  await assert.rejects(()=>acquireLock(path,{pid:456,instance:'new',startedAt:500}),/claim/);
  assert.equal(readFileSync(`${path}.claim`,'utf8'),'stale-or-live');
});

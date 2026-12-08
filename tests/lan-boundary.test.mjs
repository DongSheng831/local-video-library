import test from 'node:test';
import assert from 'node:assert/strict';
import {request} from 'node:http';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir,networkInterfaces} from 'node:os';
import {join} from 'node:path';
import {createApp,isLocalRequest} from '../src/server.mjs';

const address=Object.values(networkInterfaces()).flat().find(x=>x?.family==='IPv4'&&!x.internal)?.address;
function get(url,headers={}){return new Promise((resolve,reject)=>{
  const req=request(url,{headers},res=>{let body='';res.setEncoding('utf8');res.on('data',x=>body+=x);res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body}));});
  req.on('error',reject);req.setTimeout(3000,()=>req.destroy(new Error('test request timeout')));req.end();
});}
async function fixture(t){const dir=mkdtempSync(join(tmpdir(),'owned-boundary-')),app=createApp({dataDir:dir,port:0,host:'0.0.0.0',lan:true,lanPassword:'synthetic-password'});await app.start();t.after(async()=>{await app.close();rmSync(dir,{recursive:true,force:true});});return app;}

test('remote connection cannot gain local credentials by forging a loopback Host',{skip:!address},async t=>{
  const app=await fixture(t),base=`http://${address}:${app.boundPort}`,host=`127.0.0.1:${app.boundPort}`;
  const page=await get(base+'/images',{host});
  assert.equal(page.headers['set-cookie'],undefined,'remote connection must not receive local cookie');
  assert.match(page.body,/访问密码/);
  assert.equal((await get(base+'/api/session',{host})).status,401);
  assert.equal((await get(base+'/api/images',{host})).status,401);
});
test('authenticated LAN page does not expose the localhost cookie',{skip:!address},async t=>{
  const app=await fixture(t),base=`http://${address}:${app.boundPort}`;
  const login=await fetch(base+'/login',{method:'POST',redirect:'manual',body:new URLSearchParams({password:'synthetic-password'})});
  assert.equal(login.status,303);const cookie=login.headers.get('set-cookie').split(';')[0];
  const page=await get(base+'/images',{cookie});assert.equal(page.status,200);assert.match(page.body,/id="thumbnails"/);
  assert.equal(page.headers['set-cookie'],undefined);
  assert.equal((await get(base+'/api/images',{cookie})).status,200);
  const local=await get(app.origin+'/images');assert.ok(local.headers['set-cookie'],'loopback remains password free');
  const localCookie=local.headers['set-cookie'][0].split(';')[0];
  assert.equal((await get(base+'/api/images',{host:`127.0.0.1:${app.boundPort}`,cookie:localCookie})).status,401,'local cookie must not authorize remote requests');
});
test('local exemption requires a trusted IPv4, IPv6 or mapped loopback peer and loopback Host',()=>{
 for(const peer of ['127.0.0.1','127.0.0.2','::1','::ffff:127.0.0.1']){
  for(const host of ['127.0.0.1:47821','localhost:47821','[::1]:47821'])assert.equal(isLocalRequest({socket:{remoteAddress:peer},headers:{host}}),true);
 }
 for(const peer of ['192.168.1.30','::ffff:192.168.1.30','127.evil','',undefined])assert.equal(isLocalRequest({socket:{remoteAddress:peer},headers:{host:'127.0.0.1:47821','x-forwarded-for':'127.0.0.1','x-real-ip':'::1',forwarded:'for=127.0.0.1'}}),false);
 assert.equal(isLocalRequest({socket:{remoteAddress:'127.0.0.1'},headers:{host:'192.168.1.2:47821'}}),false);
});

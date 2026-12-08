import {existsSync,readFileSync,writeFileSync,rmSync,statSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {setTimeout as sleep} from 'node:timers/promises';

function isOwnerAlive(owner) {
  if(!Number.isSafeInteger(owner.pid)||owner.pid<=0||!Number.isFinite(owner.startedAt))return false;
  try {process.kill(owner.pid,0);}catch(error){if(error.code==='ESRCH')return false;throw new Error('无法确认原服务的状态，请先停止旧实例');}
  try {
    if(process.platform!=='win32')return true;
    const result=execFileSync('powershell.exe',['-NoProfile','-Command',`(Get-Process -Id ${owner.pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`],{encoding:'utf8',timeout:5000,windowsHide:true,stdio:['ignore','pipe','ignore']}).trim();
    const started=Date.parse(result);
    if(!Number.isFinite(started))throw new Error('Unknown process start time');
    return Math.abs(started-owner.startedAt)<2000;
  }catch{throw new Error('无法确认原服务的状态，请先停止旧实例');}
}
export async function acquireLock(path,identity,dependencies={}) {
  // 原子独占仲裁锁覆盖整个「检查旧锁—回收—新建」流程。
  // 若获取锁瞬间进程异常退出，遗留 claim 会拒绝继续，绝不猜测并删除他人的锁。
  const claim=`${path}.claim`;
  try { writeFileSync(claim,JSON.stringify(identity),{flag:'wx',mode:0o600,flush:true}); }
  catch(error){if(error.code==='EEXIST')throw new Error('另一个进程正在获取服务锁；若异常退出遗留 .claim，请先确认无服务/维护进程再处理，不能并发回收');throw error;}
  try { return await acquireClaimedLock(path,identity,dependencies); }
  finally { rmSync(claim); }
}
async function acquireClaimedLock(path,identity,dependencies) {
  const health=dependencies.health||(async()=>null);
  const alive=dependencies.isOwnerAlive||isOwnerAlive;
  const running=await health();
  let owner,original;
  if(existsSync(path)){
    original=readFileSync(path,'utf8');
    try{owner=JSON.parse(original);}catch{}
  }
  if(running){
    if(running.app==='local-video-library'&&owner?.instance===running.instance)return {acquired:false};
    throw new Error('47821 端口被其他程序或片库占用');
  }
  if(original!==undefined){
    if(owner&&alive(owner))throw new Error('原视频库正在启动或尚未正常停止，请稍后重试');
    if(!owner&&Date.now()-statSync(path).mtimeMs<2000)await sleep(2100);
    if(readFileSync(path,'utf8')!==original)throw new Error('视频库正在启动，请稍后重试');
    rmSync(path,{force:true});
  }
  writeFileSync(path,JSON.stringify(identity),{flag:'wx',mode:0o600});
  return {acquired:true};
}

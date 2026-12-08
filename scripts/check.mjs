import {readdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
const root=fileURLToPath(new URL('../',import.meta.url));
for(const dir of ['src','public','scripts','scripts/lib','tests']){
  for(const file of readdirSync(join(root,dir)).filter(f=>/\.(mjs|js)$/.test(f))){
    const result=spawnSync(process.execPath,['--check',join(root,dir,file)],{stdio:'inherit'});
    if(result.status!==0)process.exit(result.status||1);
  }
}
console.log('JavaScript syntax checks passed.');

import { runBatch, recoverBatch } from '../../scripts/lib/maintenance.mjs';
const [data,backup,id,phase] = process.argv.slice(2);
const hooks={phase:current=>{if(current===phase)process.exit(86);}};
if(phase.startsWith('restore-'))await recoverBatch({data,backup},hooks);
else await runBatch({candidates:[{id}]},{data,backup,apply:true,crf:32,preset:'ultrafast',minSaving:0},hooks);
throw new Error('中断阶段未触发');

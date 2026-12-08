// 单文件试转仅生成库外产物，不替换原件、不访问数据库。
import { join } from 'node:path';
import { isPathInside, noLinks } from './lib/common.mjs';
import { transcodeOne, human } from './lib/transcode.mjs';
const options={data:'data',crf:28,preset:'veryfast',encoder:'libx265'};
try {
  const argv=process.argv.slice(2), names={'--id':'id','--data':'data','--out':'out','--crf':'crf','--preset':'preset','--encoder':'encoder','--ffmpeg':'ffmpeg','--ffprobe':'ffprobe'};
  for(let i=0;i<argv.length;i++) {
    const name=names[argv[i]];if(!name)throw new Error(`未知参数 ${argv[i]}`);
    const value=argv[++i];if(!value||value.startsWith('--'))throw new Error('参数缺少值');options[name]=name==='crf'?Number(value):value;
  }
  if(!options.id||!options.out)throw new Error('用法：node scripts/transcode-pilot.mjs --id <UUID> --out D:/试转/新文件.mp4 [--data data]');
  const root=noLinks(options.data),out=noLinks(options.out);
  if(isPathInside(root,out))throw new Error('--out 必须位于整个 data 目录之外');
  const result=await transcodeOne({...options,videosDir:join(root,'videos'),outputPath:out,allowOversize:true});
  console.log(`状态：${result.status}${result.reason?'：'+result.reason:''}`);
  if(result.status==='produced')console.log(`${human(result.beforeSize)} → ${human(result.afterSize)}；产物：${result.outputPath}\n请试播对比画质；确认后使用带备份的批量维护入口，不能手动覆盖库内文件。`);
  if(result.status==='failed')process.exitCode=1;
}catch(error){console.error(error.message);process.exitCode=1;}

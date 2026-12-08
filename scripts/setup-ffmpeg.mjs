// 映库 · ffmpeg 安装助手
//
// 用途：把你手动下载好的 ffmpeg zip 解压到 tools/ffmpeg，并验证可用。
//       只做解压与复制，不写注册表、不改系统 PATH、不需要管理员权限。
//
// 用法：
//   node scripts/setup-ffmpeg.mjs                          # 自动找 Downloads 里的 ffmpeg zip
//   node scripts/setup-ffmpeg.mjs --zip "D:\下载\xxx.zip"   # 指定 zip 路径
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { human, PROJECT_ROOT } from './lib/common.mjs';

const targetDir = join(PROJECT_ROOT, 'tools', 'ffmpeg');
const stageDir = join(PROJECT_ROOT, 'tools', '.unpack');

function parseArgs(argv) {
  const options = { zip: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--zip') options.zip = argv[++i];
  }
  return options;
}

function findZip() {
  const candidates = [];
  const downloads = join(homedir(), 'Downloads');
  for (const dir of [downloads, PROJECT_ROOT, join(PROJECT_ROOT, 'tools')]) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      if (/ffmpeg.*\.zip$/i.test(name)) {
        const path = join(dir, name);
        try {
          const st = statSync(path);
          candidates.push({ path, size: st.size, mtime: st.mtimeMs });
        } catch {}
      }
    }
  }
  // 取最新、最大的一份
  return candidates.sort((a, b) => b.mtime - a.mtime || b.size - a.size)[0] || null;
}

function findBinary(root, name) {
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) stack.push(path);
      else if (entry.name.toLowerCase() === name) return path;
    }
  }
  return null;
}

const options = parseArgs(process.argv.slice(2));
let zipPath = options.zip;

if (!zipPath) {
  const found = findZip();
  if (!found) {
    console.error('没有找到 ffmpeg 的 zip 文件。');
    console.error('请先下载，然后用 --zip 指定路径，例如：');
    console.error('  node scripts/setup-ffmpeg.mjs --zip "C:\\Users\\你\\Downloads\\ffmpeg-master-latest-win64-gpl.zip"');
    process.exit(1);
  }
  zipPath = found.path;
  console.log(`自动找到：${zipPath}（${human(found.size, 1)}）`);
}

zipPath = resolve(zipPath);
if (!existsSync(zipPath)) {
  console.error(`文件不存在：${zipPath}`);
  process.exit(1);
}

const size = statSync(zipPath).size;
console.log(`使用压缩包：${zipPath}`);
console.log(`大小：${human(size, 1)}`);
if (size < 50 * 1024 * 1024) {
  console.warn('\n提醒：这个包小于 50 MB，可能没下载完整（完整包约 190 MB）。');
  console.warn('如果解压失败，请重新下载后再运行本脚本。\n');
}

// 解压到暂存目录
rmSync(stageDir, { recursive: true, force: true });
mkdirSync(stageDir, { recursive: true });
console.log('正在解压……');
try {
  execFileSync('tar', ['-xf', zipPath, '-C', stageDir], { stdio: 'inherit' });
} catch (error) {
  console.error(`解压失败：${error.message}`);
  console.error('可能原因：下载不完整，或文件不是 zip 格式。请重新下载。');
  process.exit(1);
}

// 找到 bin 目录里的两个可执行文件
const ffmpegBin = findBinary(stageDir, 'ffmpeg.exe');
const ffprobeBin = findBinary(stageDir, 'ffprobe.exe');
if (!ffmpegBin || !ffprobeBin) {
  console.error('解压后没有找到 ffmpeg.exe / ffprobe.exe，压缩包可能不完整。');
  process.exit(1);
}

// 复制成固定布局：tools/ffmpeg/ffmpeg.exe 与 tools/ffmpeg/ffprobe.exe
rmSync(targetDir, { recursive: true, force: true });
mkdirSync(targetDir, { recursive: true });
copyFileSync(ffmpegBin, join(targetDir, 'ffmpeg.exe'));
copyFileSync(ffprobeBin, join(targetDir, 'ffprobe.exe'));
rmSync(stageDir, { recursive: true, force: true });

// 验证
const ffmpegTarget = join(targetDir, 'ffmpeg.exe');
const ffprobeTarget = join(targetDir, 'ffprobe.exe');
try {
  const version = execFileSync(ffmpegTarget, ['-version'], { encoding: 'utf8' }).split('\n')[0];
  const probeVersion = execFileSync(ffprobeTarget, ['-version'], { encoding: 'utf8' }).split('\n')[0];
  console.log('\n安装成功。');
  console.log(`  ${ffmpegTarget}`);
  console.log(`  ${version.trim()}`);
  console.log(`  ${ffprobeTarget}`);
  console.log(`  ${probeVersion.trim()}`);
  console.log('\n检查 HEVC 编码支持：');
  const encoders = execFileSync(ffmpegTarget, ['-hide_banner', '-encoders'], { encoding: 'utf8' });
  for (const name of ['libx265', 'libx264', 'aac']) {
    console.log(`  ${name.padEnd(8)} ${encoders.includes(name) ? '可用' : '★ 缺失'}`);
  }
  console.log('\n以后运行脚本时这样指定路径：');
  console.log('  node scripts/probe-videos.mjs --ffprobe tools\\ffmpeg\\ffprobe.exe');
  console.log('  node scripts/transcode-pilot.mjs --id <视频id> --ffmpeg tools\\ffmpeg\\ffmpeg.exe --ffprobe tools\\ffmpeg\\ffprobe.exe');
} catch (error) {
  console.error(`验证失败：${error.message}`);
  process.exit(1);
}

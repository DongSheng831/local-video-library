// 启动脚本的编码回归测试。
//
// 背景：Windows PowerShell 5.1 在没有 BOM 时按「系统 ANSI 代码页」解析 .ps1。
// 若脚本里含中文（UTF-8 字节），会被当成双字节字符，可能把后面的 ASCII 字符
// （例如 `}`）一起吃掉，导致整份脚本语法错误 —— 这曾经让「启动映库」直接报错打不开。
//
// 规则：scripts/*.ps1 里只要有非 ASCII 字符，就必须带 UTF-8 BOM。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const projectRoot = new URL('..', import.meta.url);
const pathOf = (dir, name) => join(dir.pathname.replace(/^\/([A-Za-z]:)/, '$1'), name);
const scriptsDir = new URL('../scripts/', import.meta.url);
const scripts = readdirSync(scriptsDir).filter(name => name.toLowerCase().endsWith('.ps1'));
const launchers = readdirSync(projectRoot).filter(name => name.toLowerCase().endsWith('.cmd'));

test('scripts 目录下确实有 PowerShell 脚本（防止测试空跑）', () => {
  assert.ok(scripts.length > 0, '没找到任何 .ps1，测试会形同虚设');
});

for (const name of scripts) {
  test(`${name}：含非 ASCII 字符时必须带 UTF-8 BOM`, () => {
    const bytes = readFileSync(pathOf(scriptsDir, name));
    const hasBom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
    let nonAscii = false;
    for (const byte of bytes) if (byte > 127) { nonAscii = true; break; }

    if (!nonAscii) return;                       // 纯 ASCII 脚本不需要 BOM
    assert.equal(hasBom, true,
      `${name} 含非 ASCII 字符但没有 UTF-8 BOM。Windows PowerShell 5.1 会按 ANSI 解析，` +
      '可能把后续字符吞掉导致语法错误。用 UTF8Encoding($true) 重写该文件。');
  });

  test(`${name}：不应是 UTF-16`, () => {
    const bytes = readFileSync(pathOf(scriptsDir, name));
    const looksUtf16 = (bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff);
    assert.equal(looksUtf16, false, `${name} 看起来是 UTF-16，PowerShell 5.1 会解析失败`);
  });
}

test('确实找到了 .cmd 启动器（防止测试空跑）', () => {
  assert.ok(launchers.length > 0, '项目根目录没有 .cmd 启动器');
});

for (const name of launchers) {
  test(`${name}：必须使用 CRLF 换行`, () => {
    // cmd.exe 需要 CRLF。只有 LF 时它会从行中间断开，
    // 表现为「'indow' 不是内部或外部命令」这类莫名其妙的错误。
    const bytes = readFileSync(pathOf(projectRoot, name));
    const lfCount = bytes.filter(b => b === 0x0a).length;
    if (lfCount === 0) return;
    let crlf = 0;
    for (let i = 0; i < bytes.length - 1; i++) if (bytes[i] === 0x0d && bytes[i + 1] === 0x0a) crlf++;
    assert.equal(crlf, lfCount, `${name} 有 ${lfCount} 个换行但只有 ${crlf} 个是 CRLF；cmd.exe 会解析错乱`);
  });

  test(`${name}：不应带 BOM`, () => {
    // cmd.exe 会把 BOM 当成命令的一部分（显示成 @echo off 前面多出怪字符）
    const bytes = readFileSync(pathOf(projectRoot, name));
    const hasBom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
    assert.equal(hasBom, false, `${name} 带了 BOM，cmd.exe 会把 BOM 当命令的一部分`);
  });
}

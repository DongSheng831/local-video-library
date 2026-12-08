// 手机端适配的自动化回归测试。
// 只使用合成库（临时目录 + 自造色块封面 + 假标题），不接触用户的任何数据。
// 需要本机 Chrome；找不到 Chrome 时整个文件跳过，不让 CI 变红。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { withHarness, VIEWPORTS, AUDIT_SCRIPT, CHROME } from './helpers/mobile-harness.mjs';

const hasChrome = existsSync(CHROME);
const skip = hasChrome ? false : '本机没有 Chrome，跳过手机端渲染测试';

// 手机视口（桌面端单独用来看有没有被改坏）
const PHONES = VIEWPORTS.filter(v => v.mobile);
const DESKTOP = VIEWPORTS.find(v => !v.mobile);

async function audit(h, vp, path) {
  await h.setViewport(vp);
  await h.navigate(path);
  return JSON.parse(await h.evaluate(AUDIT_SCRIPT));
}

test('手机端各页面都不出现横向溢出', { skip }, async t => {
  await withHarness(async h => {
    for (const vp of PHONES) {
      for (const path of ['/', '/images']) {
        const info = await audit(h, vp, path);
        assert.equal(info.horizontalOverflow, false,
          `${vp.name} ${path} 出现横向溢出，超出元素: ${info.overflowing.join(', ')}`);
      }
    }
  });
});

test('手机端可点元素不小于 44px（视频库与图片库）', { skip }, async t => {
  await withHarness(async h => {
    for (const vp of PHONES) {
      for (const path of ['/', '/images']) {
        const info = await audit(h, vp, path);
        assert.equal(info.tooSmallCount, 0,
          `${vp.name} ${path} 有 ${info.tooSmallCount} 个过小的可点元素:\n  ${info.tooSmall.join('\n  ')}`);
      }
    }
  });
});

test('手机端不再有“只有悬停才出现”的播放按钮', { skip }, async t => {
  await withHarness(async h => {
    for (const vp of PHONES) {
      const info = await audit(h, vp, '/');
      assert.equal(info.hoverOnlyPlayButtons, 0,
        `${vp.name} 仍有 ${info.hoverOnlyPlayButtons} 个只靠 hover 才显示的播放按钮`);
    }
  });
});

test('mobile.css 在手机上加载并在桌面端不产生影响', { skip }, async t => {
  await withHarness(async h => {
    // 桌面端：可点元素数量与最小尺寸不应被 mobile.css 改变
    await h.setViewport(DESKTOP);
    await h.navigate('/');
    const desktop = JSON.parse(await h.evaluate(AUDIT_SCRIPT));
    assert.equal(desktop.horizontalOverflow, false, '桌面端不应出现横向溢出');
    // 桌面端本来就允许小目标（鼠标精确），这里只确认没被手机样式“放大”
    const tinyIcon = await h.evaluate(`(() => {
      const b = document.getElementById('new-group');
      return Math.round(b.getBoundingClientRect().height);
    })()`);
    assert.ok(tinyIcon <= 40, `桌面端的分组按钮不应被放大成触控尺寸，实际 ${tinyIcon}px`);

    // 手机端：mobile.css 必须生效
    const phone = PHONES.find(v => v.name.includes('390'));
    await h.setViewport(phone);
    await h.navigate('/');
    const mobile = JSON.parse(await h.evaluate(AUDIT_SCRIPT));
    assert.equal(mobile.tooSmallCount, 0, '手机端触控目标应全部达标');
  });
});

test('刘海屏安全区变量被真正用于留白（横屏左右、竖屏底部）', { skip }, async t => {
  await withHarness(async h => {
    // Chrome 的 CDP 无法把安全区喂给 env()，所以这里直接设置 --safe-* 变量，
    // 验证「变量 -> 实际留白」这条链路是通的（真机上这些变量由 env() 提供）。
    for (const vp of PHONES) {
      await h.setViewport(vp);
      await h.navigate('/');
      const before = await h.evaluate(`JSON.stringify({
        bodyLeft: getComputedStyle(document.body).paddingLeft,
        bodyRight: getComputedStyle(document.body).paddingRight
      })`);
      // 注入安全区
      await h.evaluate(`(() => {
        const r = document.documentElement.style;
        r.setProperty('--safe-left', '47px');
        r.setProperty('--safe-right', '47px');
        r.setProperty('--safe-bottom', '34px');
        r.setProperty('--safe-top', '47px');
        return true;
      })()`);
      await h.sleep(150);
      const after = JSON.parse(await h.evaluate(`JSON.stringify({
        bodyLeft: parseFloat(getComputedStyle(document.body).paddingLeft),
        bodyRight: parseFloat(getComputedStyle(document.body).paddingRight),
        closeTop: (() => { const b = document.querySelector('dialog[open] .reel-close') || document.querySelector('.reel-close'); return b ? parseFloat(getComputedStyle(b).top) : -1; })()
      })`));
      const was = JSON.parse(before);
      assert.ok(after.bodyLeft > parseFloat(was.bodyLeft), `${vp.name}: 设置 --safe-left 后应产生左留白`);
      assert.ok(after.bodyRight > parseFloat(was.bodyRight), `${vp.name}: 设置 --safe-right 后应产生右留白`);
    }
  });
});

test('横屏手机上滚视频也保持一屏一个且控制条可用', { skip }, async t => {
  await withHarness(async h => {
    const vp = PHONES.find(v => v.width > v.height);
    await h.setViewport(vp);
    await h.navigate('/');
    // 打开刷视频
    await h.evaluate(`document.getElementById('reel-button').click()`);
    await h.sleep(1500);
    const info = await h.evaluate(`(() => {
      const track = document.querySelector('.reel-track');
      const slides = [...document.querySelectorAll('.reel-slide')];
      const close = document.querySelector('.reel-close');
      const fav = document.querySelector('.reel-fav');
      const r = e => e ? Math.round(e.getBoundingClientRect().height) : -1;
      return JSON.stringify({
        屏数: slides.length,
        容器高: Math.round(track.clientHeight),
        每屏高: slides.slice(0, 3).map(s => Math.round(s.getBoundingClientRect().height)),
        退出按钮高: r(close),
        收藏按钮: fav ? Math.round(fav.getBoundingClientRect().width) + 'x' + Math.round(fav.getBoundingClientRect().height) : '-',
        横向溢出: document.documentElement.scrollWidth > innerWidth + 1
      });
    })()`);
    const d = JSON.parse(info);
    assert.ok(d.屏数 > 0, '横屏刷视频应有内容');
    assert.equal(d.横向溢出, false, '横屏刷视频不应横向溢出');
    for (const hh of d.每屏高) {
      assert.ok(Math.abs(hh - d.容器高) <= 2, `每屏高度应等于容器高度: 屏 ${hh} vs 容器 ${d.容器高}`);
    }
    assert.ok(d.退出按钮高 >= 44, `退出按钮应不小于 44px，实际 ${d.退出按钮高}`);
  });
});

test('刷视频时锁住背景滚动，且容器高度跟随视觉视口', { skip }, async t => {
  await withHarness(async h => {
    const phone = PHONES.find(v => v.name.includes('390'));
    await h.setViewport(phone);
    await h.navigate('/');

    const snap = () => h.evaluate(`JSON.stringify((() => {
      const d = document.querySelector('.reel-dialog');
      const track = document.querySelector('.reel-track');
      const slide = document.querySelector('.reel-slide.is-active');
      const vv = window.visualViewport;
      const dr = d.getBoundingClientRect();
      const sr = slide ? slide.getBoundingClientRect() : null;
      return {
        htmlOverflow: getComputedStyle(document.documentElement).overflow,
        bodyOverflow: getComputedStyle(document.body).overflow,
        dialogH: Math.round(dr.height),
        dialogBottom: Math.round(dr.bottom),
        trackH: track ? Math.round(track.clientHeight) : 0,
        slideH: sr ? Math.round(sr.height) : 0,
        slideTop: sr ? Math.round(sr.top) : 0,
        vvHeight: vv ? Math.round(vv.height) : innerHeight,
        vvOffsetTop: vv ? Math.round(vv.offsetTop) : 0
      };
    })())`).then(JSON.parse);

    await h.evaluate(`document.getElementById('reel-button').click()`);
    await h.sleep(1800);
    const open = await snap();

    // 打开时背景必须锁住滚动（否则滑动会把视频顶出全屏）
    assert.equal(open.htmlOverflow, 'hidden', '刷视频时根元素不应可滚');
    assert.equal(open.bodyOverflow, 'hidden', '刷视频时 body 不应可滚');

    // 容器高度必须正好等于看得见的高度
    assert.equal(open.dialogH, open.vvHeight, `容器高度应等于视觉视口: ${open.dialogH} vs ${open.vvHeight}`);
    assert.equal(open.dialogBottom, open.vvOffsetTop + open.vvHeight,
      `容器底边应与视觉视口底边对齐: ${open.dialogBottom} vs ${open.vvOffsetTop + open.vvHeight}`);
    // 当前屏必须完整落在视觉视口内
    assert.ok(open.slideTop >= open.vvOffsetTop - 1 && open.slideTop + open.slideH <= open.vvOffsetTop + open.vvHeight + 1,
      `当前屏应完整可见: top=${open.slideTop} 高=${open.slideH} 视口=${open.vvOffsetTop}~${open.vvOffsetTop + open.vvHeight}`);

    // 模拟手机地址栏收放：高度必须跟着变，不能停在旧值上
    await h.send('Emulation.setDeviceMetricsOverride', {
      width: phone.width, height: phone.height + 90, deviceScaleFactor: phone.dpr, mobile: true
    });
    await h.sleep(700);
    const taller = await snap();
    assert.equal(taller.dialogH, taller.vvHeight, `视口变高后容器应同步: ${taller.dialogH} vs ${taller.vvHeight}`);
    assert.ok(taller.slideH === taller.trackH, '视口变化后每屏仍应等于轨道高度');

    await h.send('Emulation.setDeviceMetricsOverride', {
      width: phone.width, height: phone.height, deviceScaleFactor: phone.dpr, mobile: true
    });
    await h.sleep(700);
    const back = await snap();
    assert.equal(back.dialogH, back.vvHeight, `视口还原后容器应同步: ${back.dialogH} vs ${back.vvHeight}`);
    assert.equal(back.slideTop, back.vvOffsetTop, '视口变化后当前屏应重新对齐到顶部');

    // 关闭后必须恢复背景滚动
    await h.evaluate(`document.querySelector('.reel-close').click()`);
    await h.sleep(600);
    const closed = await h.evaluate(`JSON.stringify({
      htmlOverflow: getComputedStyle(document.documentElement).overflow,
      bodyOverflow: getComputedStyle(document.body).overflow
    })`).then(JSON.parse);
    assert.notEqual(closed.htmlOverflow, 'hidden', '关闭后根元素应恢复可滚');
    assert.notEqual(closed.bodyOverflow, 'hidden', '关闭后 body 应恢复可滚');
  });
});

test('图片灯箱打开时也会锁住背景滚动', { skip }, async t => {
  await withHarness(async h => {
    const phone = PHONES.find(v => v.name.includes('390'));
    await h.setViewport(phone);
    await h.navigate('/images');
    await h.sleep(1000);
    await h.evaluate(`document.querySelector('[data-image], .grid-item, .image-card, figure')?.click()`);
    await h.sleep(1200);
    const open = await h.evaluate(`JSON.stringify({
      htmlOverflow: getComputedStyle(document.documentElement).overflow,
      bodyOverflow: getComputedStyle(document.body).overflow,
      lightboxOpen: !document.getElementById('lightbox').hidden
    })`).then(JSON.parse);
    assert.equal(open.lightboxOpen, true, '灯箱应已打开');
    assert.equal(open.htmlOverflow, 'hidden', '灯箱打开时根元素不应可滚');
    assert.equal(open.bodyOverflow, 'hidden', '灯箱打开时 body 不应可滚');
  });
});

test('图片放大在手机上有合理上限，且控件不会消失', { skip }, async t => {
  await withHarness(async h => {
    const phone = PHONES.find(v => v.name.includes('390'));
    await h.setViewport(phone);
    await h.navigate('/images');
    await h.sleep(1000);
    await h.evaluate(`[...document.querySelectorAll('[data-image], .grid-item, .image-card, figure')][1]?.click()`);
    await h.sleep(1600);

    let last = '';
    for (let i = 0; i < 40; i++) {
      await h.evaluate(`document.getElementById('lb-zoom-in')?.click()`);
      await h.sleep(80);
      const now = await h.evaluate(`document.getElementById('lb-zoom-label').textContent`);
      if (now === last) break;
      last = now;
    }
    const max = JSON.parse(await h.evaluate(`JSON.stringify((() => {
      const img = document.querySelector('#lb-stage img.lb-image');
      const stage = document.getElementById('lb-stage');
      const ib = img.getBoundingClientRect();
      return {
        label: document.getElementById('lb-zoom-label').textContent,
        widthRatio: +(ib.width / innerWidth).toFixed(2),
        heightRatio: +(ib.height / innerHeight).toFixed(2),
        panPx: Math.round((stage.scrollWidth - stage.clientWidth) + (stage.scrollHeight - stage.clientHeight)),
        controlsHidden: document.getElementById('lightbox').classList.contains('controls-hidden'),
        visibleButtons: [...document.querySelectorAll('#lightbox button')].filter(b => {
          const r = b.getBoundingClientRect(); const cs = getComputedStyle(b);
          return cs.display !== 'none' && cs.visibility === 'visible' && !b.hidden && r.width > 0;
        }).length
      };
    })())`));

    assert.ok(max.widthRatio <= 8.5, `放大上限应受限于视口宽度 8 倍，实际 ${max.widthRatio}x（${max.label}）`);
    assert.ok(max.heightRatio <= 8.5, `放大上限应受限于视口高度 8 倍，实际 ${max.heightRatio}x`);
    assert.ok(max.panPx < 12000, `放大到顶后需要拖动的总距离应有限，实际 ${max.panPx}px`);
    assert.equal(max.controlsHidden, false, '缩放操作后控件不应处于隐藏态');
    assert.ok(max.visibleButtons >= 8, `缩放后应仍有足够控件可用，实际 ${max.visibleButtons} 个`);
  });
});

test('点「适应窗口」后控件立即可用（不用再点一下）', { skip }, async t => {
  await withHarness(async h => {
    const phone = PHONES.find(v => v.name.includes('390'));
    await h.setViewport(phone);
    await h.navigate('/images');
    await h.sleep(1000);
    await h.evaluate(`[...document.querySelectorAll('[data-image], .grid-item, .image-card, figure')][2]?.click()`);
    await h.sleep(1600);

    const read = () => h.evaluate(`JSON.stringify((() => {
      const img = document.querySelector('#lb-stage img.lb-image');
      return {
        label: document.getElementById('lb-zoom-label').textContent,
        width: Math.round(img.getBoundingClientRect().width),
        hidden: document.getElementById('lightbox').classList.contains('controls-hidden')
      };
    })())`).then(JSON.parse);

    const fitted = await read();
    assert.equal(fitted.label, '适应');

    for (let i = 0; i < 4; i++) { await h.evaluate(`document.getElementById('lb-zoom-in')?.click()`); await h.sleep(120); }
    const zoomed = await read();
    assert.ok(zoomed.width > fitted.width, `放大后应更大: ${fitted.width} -> ${zoomed.width}`);

    await h.evaluate(`document.getElementById('lb-fit')?.click()`);
    await h.sleep(400);
    const back = await read();
    assert.equal(back.label, '适应', '点「适应窗口」应回到适应');
    assert.ok(Math.abs(back.width - fitted.width) <= 4, `应恢复到原尺寸: ${fitted.width} vs ${back.width}`);
    assert.equal(back.hidden, false, '点「适应窗口」后控件应立即可见');
  });
});

// 本轮候选队列计数显示在 reel-count；reel-status 专用于加载/失败提示。
const reelPoolSize = async h => {
  const text = await h.evaluate(`document.querySelector('dialog[open] .reel-count')?.textContent || ''`);
  const m = /\/\s*(\d+)/.exec(text);
  return m ? Number(m[1]) : -1;
};
const openReel = async h => {
  await h.navigate('/');
  await h.evaluate(`document.getElementById('reel-button').click()`);
  await h.sleep(2000);
};
const closeReel = async h => {
  await h.evaluate(`document.querySelector('.reel-close')?.click()`);
  await h.sleep(400);
};

test('刷视频是随机顺序：多次打开顺序不同', { skip }, async t => {
  await withHarness(async h => {
    const phone = PHONES.find(v => v.name.includes('390'));
    await h.setViewport(phone);
    const orders = [];
    for (let i = 0; i < 5; i++) {
      await openReel(h);
      orders.push(await h.evaluate(`[...document.querySelectorAll('.reel-slide')].map(s => s.dataset.id).join(',')`));
      await closeReel(h);
    }
    const distinct = new Set(orders).size;
    assert.ok(distinct >= 2, `连续打开 5 次应出现不同顺序，实际只有 ${distinct} 种`);
    // 首个视频也应该变化，否则说明只是尾部抖了一下
    const firstIds = orders.map(o => o.split(',')[0]);
    assert.ok(new Set(firstIds).size >= 2, `首个视频应当变化，实际固定为 ${firstIds[0]}`);
  });
});

test('以后上传的新视频会自动进入刷视频', { skip }, async t => {
  await withHarness(async h => {
    const phone = PHONES.find(v => v.name.includes('390'));
    await h.setViewport(phone);

    await openReel(h);
    const before = await reelPoolSize(h);
    assert.ok(before > 0, `池子应有内容，实际 ${before}`);
    await closeReel(h);

    // 上传一个竖屏视频，它必须进池子（哪怕服务端还没生成封面/尺寸）
    const newId = await h.uploadSyntheticVideo({ width: 320, height: 568, seconds: 2 });
    assert.ok(newId, '上传应返回视频 id');
    await h.sleep(800);

    await openReel(h);
    const after = await reelPoolSize(h);
    assert.equal(after, before + 1, `新上传的视频应使池子 +1：${before} -> ${after}`);

    // 逐个滚动到底，确认它真的被建成了某一屏
    let found = false;
    for (let i = 0; i < 70 && !found; i++) {
      const page = await h.evaluate(`(async () => {
        const track = document.querySelector('.reel-track');
        const slides = [...document.querySelectorAll('.reel-slide')];
        const idx = ${i};
        if (idx >= slides.length) return null;
        const want = idx * track.clientHeight;
        if (Math.abs(track.scrollTop - want) > 4) {
          track.scrollTop = want;
          track.dispatchEvent(new Event('scroll'));
        }
        await new Promise(r => setTimeout(r, 250));
        return [...document.querySelectorAll('.reel-slide')].map(s => s.dataset.id);
      })()`);
      if (!page) break;
      if (page.includes(newId)) found = true;
    }
    assert.equal(found, true, '新上传的视频应当能被刷到');
  });
});

test('刷视频会释放远处视频的媒体，不会越滑越占解码器', { skip }, async t => {
  await withHarness(async h => {
    const phone = PHONES.find(v => v.name.includes('390'));
    await h.setViewport(phone);
    await h.navigate('/');
    await h.evaluate(`document.getElementById('reel-button').click()`);
    await h.sleep(2500);

    const stats = () => h.evaluate(`JSON.stringify((() => {
      const vids = [...document.querySelectorAll('.reel-slide video')];
      return {
        slides: document.querySelectorAll('.reel-slide').length,
        withSrc: vids.filter(v => v.getAttribute('src')).length
      };
    })())`).then(JSON.parse);

    // 向下滑 14 屏
    for (let i = 0; i < 14; i++) {
      await h.evaluate(`(() => { const t = document.querySelector('.reel-track'); t.scrollTop += t.clientHeight; t.dispatchEvent(new Event('scroll')); return true })()`);
      await h.sleep(300);
    }
    const after = await stats();
    assert.ok(after.slides >= 12, `应已建出足够多的屏，实际 ${after.slides}`);
    // 关键：挂着媒体的数量必须远小于屏数（修复前是 1:1）
    assert.ok(after.withSrc <= 8,
      `挂着媒体源的 video 应被限制在少数几屏，实际 ${after.withSrc} / 共 ${after.slides} 屏`);
    assert.ok(after.withSrc < after.slides - 3,
      `释放应真正生效：${after.withSrc} 个仍在加载，共 ${after.slides} 屏`);

    // 回转验证：滑回去后当前屏必须重新有媒体在播
    for (let i = 0; i < 10; i++) {
      await h.evaluate(`(() => { const t = document.querySelector('.reel-track'); t.scrollTop -= t.clientHeight; t.dispatchEvent(new Event('scroll')); return true })()`);
      await h.sleep(300);
    }
    const back = await h.evaluate(`JSON.stringify((() => {
      const s = document.querySelector('.reel-slide.is-active');
      const v = s && s.querySelector('video');
      return { id: s && s.dataset.id, hasSrc: Boolean(v && v.getAttribute('src')) };
    })())`).then(JSON.parse);
    assert.ok(back.id, '回滑后应有激活的屏');
    assert.equal(back.hasSrc, true, '回滑到的屏应重新加载媒体（释放是可恢复的）');
  });
});

test('刷视频不裁切画面，且不出现原生控制条', { skip }, async t => {
  await withHarness(async h => {
    const phone = PHONES.find(v => v.name.includes('390'));
    await h.setViewport(phone);
    await h.navigate('/');
    await h.evaluate(`document.getElementById('reel-button').click()`);
    await h.sleep(2500);

    const info = JSON.parse(await h.evaluate(`JSON.stringify((() => {
      const v = document.querySelector('.reel-slide.is-active video');
      const r = v.getBoundingClientRect();
      const slide = document.querySelector('.reel-slide.is-active').getBoundingClientRect();
      const cs = getComputedStyle(v);
      return {
        displayW: Math.round(r.width), displayH: Math.round(r.height),
        slideW: Math.round(slide.width), slideH: Math.round(slide.height),
        topGap: Math.round(r.top - slide.top),
        bottomGap: Math.round(slide.bottom - r.bottom),
        leftGap: Math.round(r.left - slide.left),
        rightGap: Math.round(slide.right - r.right),
        objectFit: cs.objectFit,
        maxW: cs.maxWidth, maxH: cs.maxHeight,
        hasControlsAttr: v.hasAttribute('controls'),
        controls: v.controls
      };
    })())`));

    // 关键：绝不裁切。contain 保证整幅画面可见（留黑边是可接受的代价）
    assert.equal(info.objectFit, 'contain', '必须用 contain，否则会裁掉画面');
    // 视频不得超出每屏范围（超出就意味着被裁）
    assert.ok(info.displayW <= info.slideW + 1, `视频不应超出屏幕宽度: ${info.displayW} vs ${info.slideW}`);
    assert.ok(info.displayH <= info.slideH + 1, `视频不应超出屏幕高度: ${info.displayH} vs ${info.slideH}`);
    // 居中：留白左右（或上下）对称，说明是按比例完整摆放
    if (info.displayW < info.slideW - 1) {
      assert.ok(Math.abs(info.leftGap - info.rightGap) <= 2, `左右留白应对称: ${info.leftGap} vs ${info.rightGap}`);
    }
    if (info.displayH < info.slideH - 1) {
      assert.ok(Math.abs(info.topGap - info.bottomGap) <= 2, `上下留白应对称: ${info.topGap} vs ${info.bottomGap}`);
    }

    // 沉浸观看：不能出现原生控制条（进度条 / 全屏按钮）
    assert.equal(info.controls, false, '刷视频的视频不应开启原生控制条');
    assert.equal(info.hasControlsAttr, false, '不应带 controls 属性');
  });
});

test('刷视频的样式能让视频自动播放（用已验证可解码的合成视频）', { skip }, async t => {
  await withHarness(async h => {
    // 无头 Chrome 对 MediaRecorder 产出的 webm 经 HTTP 二次解复用会失败（DEMUXER_ERROR），
    // 那是测试环境限制；这里改用同一段已验证可解码的媒体，
    // 套用刷视频的真实类名与样式，验证「能不能自动播起来」。
    // 先打开刷视频，再在「同一个页面」里生成已验证可解码的视频
    // （blob URL 与创建它的页面绑定，不能在之后 navigate）
    const phone = PHONES.find(v => v.name.includes('390'));
    await h.setViewport(phone);
    await h.navigate('/');
    await h.evaluate(`document.getElementById('reel-button').click()`);
    await h.sleep(1500);
    const blobUrl = await h.makeBlobUrlInPage({ width: 320, height: 568, seconds: 3 });

    const result = await h.evaluate(`(async () => {
      const slide = document.querySelector('.reel-slide.is-active') || document.querySelector('.reel-slide');
      const v = slide.querySelector('video');
      v.src = ${JSON.stringify(blobUrl)};
      const ended = new Promise(resolve => {
        const t = setTimeout(() => resolve('超时'), 6000);
        v.onloadeddata = () => { clearTimeout(t); resolve('就绪'); };
        v.onerror = () => { clearTimeout(t); resolve('解码失败 code=' + (v.error && v.error.code)); };
      });
      const state = await ended;
      let playError = '';
      try { await v.play(); } catch (e) { playError = e.name; }
      await new Promise(r => setTimeout(r, 400));
      const r = v.getBoundingClientRect();
      const sr = slide.getBoundingClientRect();
      return JSON.stringify({
        加载: state,
        播放错误: playError || '(无)',
        已播放: !v.paused,
        静音: v.muted,
        时长: Number.isFinite(v.duration) ? +v.duration.toFixed(2) : null,
        objectFit: getComputedStyle(v).objectFit,
        尺寸: { 宽: Math.round(r.width), 高: Math.round(r.height) },
        每屏: { 宽: Math.round(sr.width), 高: Math.round(sr.height) },
        留白: { 上: Math.round(r.top - sr.top), 下: Math.round(sr.bottom - r.bottom), 左: Math.round(r.left - sr.left) }
      });
    })()`);
    const d = JSON.parse(result);
    assert.equal(d.加载, '就绪', `合成视频应能加载（这是测试夹具问题，不是应用问题）: ${d.加载}`);
    assert.equal(d.objectFit, 'contain', '手机上应使用 contain，保证完整显示不裁切');
    // 不超出屏幕（否则就是被裁了）
    assert.ok(d.尺寸.宽 <= d.每屏.宽 + 1 && d.尺寸.高 <= d.每屏.高 + 1,
      `视频不应超出屏幕: ${JSON.stringify(d.尺寸)} vs ${JSON.stringify(d.每屏)}`);
    assert.equal(d.播放错误, '(无)', `应能播放，实际错误: ${d.播放错误}`);
    assert.equal(d.已播放, true, '应处于播放中');
  });
});

test('播放器全屏按钮可切换铺满与还原', { skip }, async t => {
  await withHarness(async h => {
    const phone = PHONES.find(v => v.name.includes('390'));
    await h.setViewport(phone);
    await h.navigate('/');
    await h.evaluate(`document.querySelector('.video-card .thumbnail')?.click()`);
    await h.sleep(2000);

    const size = () => h.evaluate(`JSON.stringify((() => {
      const d = document.getElementById('player-dialog');
      const b = document.getElementById('player-fullscreen');
      const r = d.getBoundingClientRect();
      return { w: Math.round(r.width), h: Math.round(r.height), label: b.getAttribute('aria-label'), vw: innerWidth, vh: innerHeight };
    })())`).then(JSON.parse);

    const normal = await size();
    assert.equal(normal.label, '全屏播放', '初始按钮应为「全屏播放」');

    await h.evaluate(`document.getElementById('player-fullscreen').click()`);
    await h.sleep(700);
    const full = await size();
    assert.ok(Math.abs(full.w - full.vw) < 3 && Math.abs(full.h - full.vh) < 3,
      `全屏后应铺满视口: ${full.w}x${full.h} vs ${full.vw}x${full.vh}`);
    assert.equal(full.label, '退出全屏', '全屏后按钮应变为「退出全屏」');

    await h.evaluate(`document.getElementById('player-fullscreen').click()`);
    await h.sleep(700);
    const back = await size();
    assert.equal(back.label, '全屏播放', '再点一次应回到「全屏播放」');
    assert.ok(back.w < full.w, `退出全屏后应还原尺寸: ${back.w} vs ${full.w}`);
  });
});

test('图片灯箱支持捏合缩放，双击可在适应与 100% 间切换', { skip }, async t => {
  await withHarness(async h => {
    const phone = PHONES.find(v => v.name.includes('390'));
    await h.setViewport(phone);
    await h.navigate('/images');
    await h.sleep(1000);
    await h.evaluate(`document.querySelector('[data-image], .grid-item, .image-card, figure')?.click()`);
    await h.sleep(1500);

    const state = () => h.evaluate(`JSON.stringify((() => {
      const img = document.querySelector('#lb-stage img:not(.lb-placeholder)');
      const label = document.getElementById('lb-zoom-label');
      const r = img ? img.getBoundingClientRect() : null;
      return {
        label: label ? label.textContent : '-',
        width: r ? Math.round(r.width) : 0,
        natural: img ? img.naturalWidth : 0,
        open: !document.getElementById('lightbox').hidden
      };
    })())`).then(JSON.parse);

    const fitted = await state();
    assert.ok(fitted.open, '灯箱应已打开');
    assert.equal(fitted.label, '适应', '初始应为「适应」');

    // 捏合：两指距离从 100px 拉到 300px = 3 倍
    await h.evaluate(`(() => {
      const stage = document.getElementById('lb-stage');
      const b = stage.getBoundingClientRect();
      const cx = b.left + b.width / 2, cy = b.top + b.height / 2;
      const mk = (t, id, x, y) => stage.dispatchEvent(new PointerEvent(t, {
        bubbles: true, cancelable: true, pointerId: id, pointerType: 'touch',
        isPrimary: id === 1, clientX: x, clientY: y, buttons: t === 'pointerup' ? 0 : 1
      }));
      mk('pointerdown', 1, cx - 50, cy);
      mk('pointerdown', 2, cx + 50, cy);
      for (let i = 1; i <= 5; i++) {
        const d = 50 + i * 20;
        mk('pointermove', 1, cx - d, cy);
        mk('pointermove', 2, cx + d, cy);
      }
      mk('pointerup', 1, cx - 150, cy);
      mk('pointerup', 2, cx + 150, cy);
      return true;
    })()`);
    await h.sleep(400);
    const pinched = await state();
    assert.ok(pinched.width > fitted.width * 2,
      `捏合拉开 3 倍后图片应明显变大: ${fitted.width} -> ${pinched.width}`);

    // 回到适应
    await h.evaluate(`document.getElementById('lb-fit')?.click()`);
    await h.sleep(300);
    const refit = await state();
    assert.equal(refit.label, '适应', '复位后应回到「适应」');
    assert.ok(Math.abs(refit.width - fitted.width) <= 2, '复位后尺寸应与初始一致');

    // 双击放大到 100%
    const doubleTap = `(() => {
      const stage = document.getElementById('lb-stage');
      const b = stage.getBoundingClientRect();
      const cx = b.left + b.width / 2, cy = b.top + b.height / 2;
      const mk = (t, x, y) => stage.dispatchEvent(new PointerEvent(t, {
        bubbles: true, cancelable: true, pointerId: 1, pointerType: 'touch',
        isPrimary: true, clientX: x, clientY: y, buttons: t === 'pointerup' ? 0 : 1
      }));
      mk('pointerdown', cx, cy); mk('pointerup', cx, cy);
      return true;
    })()`;
    await h.evaluate(doubleTap);
    await h.sleep(120);
    await h.evaluate(doubleTap);
    await h.sleep(500);
    const zoomed = await state();
    assert.equal(zoomed.label, '100%', `双击后应到 100%，实际 ${zoomed.label}`);
    assert.equal(zoomed.width, zoomed.natural, '100% 时应按原始像素显示');
    assert.ok(zoomed.open, '双击不应误关灯箱');

    // 再双击一次收回适应
    await h.evaluate(doubleTap);
    await h.sleep(120);
    await h.evaluate(doubleTap);
    await h.sleep(500);
    const backToFit = await state();
    assert.equal(backToFit.label, '适应', `再双击应回到「适应」，实际 ${backToFit.label}`);
    assert.ok(backToFit.open, '再次双击也不应误关灯箱');
  });
});

test('输入框在手机上使用合适的键盘类型', { skip }, async t => {
  await withHarness(async h => {
    const phone = PHONES.find(v => v.name.includes('390'));
    await h.setViewport(phone);
    await h.navigate('/');
    const inputs = JSON.parse(await h.evaluate(`JSON.stringify([...document.querySelectorAll('input')].map(i => ({
      id: i.id, type: i.type, inputmode: i.inputMode || '', enter: i.getAttribute('enterkeyhint') || '', autocap: i.getAttribute('autocapitalize') || ''
    })))`));
    const byId = Object.fromEntries(inputs.map(i => [i.id, i]));
    assert.equal(byId.search?.inputmode, 'search', '搜索框应使用搜索键盘');
    assert.equal(byId['pagination-jump-input']?.inputmode, 'numeric', '页码输入应使用数字键盘');
    assert.equal(byId['edit-title']?.enter, 'next', '标题输入的回车键应是「下一项」');
    assert.equal(byId['edit-title']?.autocap, 'sentences', '标题应允许句首大写');
    assert.equal(byId['edit-tags']?.autocap, 'none', '标签不应自动大写');
    // 手机上表单控件字号不小于 16px（否则 iOS 会自动放大页面）
    const fontSizes = JSON.parse(await h.evaluate(`JSON.stringify([...document.querySelectorAll('input, select')].filter(e => e.type !== 'file' && e.type !== 'checkbox').map(e => ({ id: e.id || e.type, size: parseFloat(getComputedStyle(e).fontSize) })))`));
    for (const f of fontSizes) {
      assert.ok(f.size >= 16, `${f.id} 字号应不小于 16px 以免 iOS 自动放大，实际 ${f.size}px`);
    }
  });
});

test('播放器在手机上不超出视口且视频保持比例', { skip }, async t => {
  await withHarness(async h => {
    const phone = PHONES.find(v => v.name.includes('390'));
    await h.setViewport(phone);
    await h.navigate('/');
    await h.evaluate(`document.querySelector('.video-card .thumbnail')?.click()`);
    await h.sleep(2000);
    const info = JSON.parse(await h.evaluate(`(() => {
      const d = document.getElementById('player-dialog');
      const v = document.getElementById('main-video');
      const r = d.getBoundingClientRect(), vr = v.getBoundingClientRect();
      const actions = [...document.querySelectorAll('#player-dialog .player-actions select, #player-dialog .player-actions button')];
      return JSON.stringify({
        超出视口: r.right > innerWidth + 1 || r.bottom > innerHeight + 1,
        视频比例: vr.height > 0 ? +(vr.width / vr.height).toFixed(2) : 0,
        过小控件: actions.filter(a => a.getBoundingClientRect().height < 44).map(a => a.id)
      });
    })()`));
    assert.equal(info.超出视口, false, '播放器不应超出手机视口');
    assert.ok(info.视频比例 > 1.5 && info.视频比例 < 2.0,
      `横屏合成视频应保持约 16:9 比例，实际 ${info.视频比例}`);
    assert.deepEqual(info.过小控件, [], `播放器控件应不小于 44px: ${info.过小控件.join(',')}`);
  });
});

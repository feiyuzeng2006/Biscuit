import { expect } from '@playwright/test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../test-results');
const prefix = `${process.platform}-${process.env.FEIYU_TEST_STAGE || (process.env.FEIYU_TEST_EXECUTABLE ? 'packaged' : 'source')}-${process.env.FEIYU_TEST_SCALE || 'system'}`;
export async function retainLayout(page, label) {
  await fs.mkdir(root, {recursive:true});
  const geometry = await page.evaluate(() => {
    const selectors = ['.side','.sheet','.stream','.composer','#input','#send','.files-panel','.preview-empty','.file-preview'];
    return {width:innerWidth,height:innerHeight,dpr:devicePixelRatio,files:document.body.dataset.files,
      rects:Object.fromEntries(selectors.map(selector => {
        const el = document.querySelector(selector);
        if (!el) return [selector,null];
        const r = el.getBoundingClientRect();
        const hit = document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
        return [selector,{x:r.x,y:r.y,width:r.width,height:r.height,hit:hit?.outerHTML.slice(0,300),
          receivesPointer:!!hit && (hit === el || el.contains(hit)),position:getComputedStyle(el).position}];
      }))};
  });
  await fs.writeFile(path.join(root,`${prefix}-${label}.json`),JSON.stringify(geometry,null,2));
  await page.screenshot({path:path.join(root,`${prefix}-${label}.png`)});
  return geometry;
}
export async function checkLayout(application,page,content) {
  const original = await application.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].getContentSize());
  await application.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].unmaximize());
  try {
    for (const [width,height] of [[800,560],[1024,768],[1098,768],[1102,768],[1440,920]]) {
      await application.evaluate(({BrowserWindow},size) => BrowserWindow.getAllWindows()[0].setContentSize(...size),[width,height]);
      // Windows fractional device scales round native frame/content bounds by up to 2 CSS px.
      await expect.poll(async () => {
        const size = await page.evaluate(() => [innerWidth,innerHeight]);
        return Math.max(Math.abs(size[0]-width), Math.abs(size[1]-height));
      }).toBeLessThanOrEqual(process.platform === 'win32' ? 2 : 0);
      for (const open of [false,true]) {
        if (await page.locator('body').getAttribute('data-files') !== (open?'on':'off')) await page.locator('#act-files').click();
        await expect(page.locator('.files-panel'))[open?'toBeVisible':'toBeHidden']();
        if (!open && await page.locator('body').getAttribute('data-side') === 'on') await expect(page.locator('#side-status')).toBeVisible();
        await page.locator('#input').fill('布局输入 中文 😀');
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const g = await retainLayout(page,`${content}-${width}x${height}-${open?'on':'off'}`);
        await page.locator('#input').click();
        await expect(page.locator('#input')).toBeFocused();
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        // Ordinary click actionability checks include pointer interception; no dispatch/force.
        await page.locator('#send').click({trial:true});
        for (const selector of ['#input','#send']) {
          const r = g.rects[selector];
          expect(r.receivesPointer,JSON.stringify(g)).toBe(true);
          expect(r.x).toBeGreaterThanOrEqual(0); expect(r.y).toBeGreaterThanOrEqual(0);
          expect(r.x+r.width).toBeLessThanOrEqual(g.width+1);
          expect(r.y+r.height).toBeLessThanOrEqual(g.height+1);
        }
        const composer = g.rects['.composer'];
        const reading = g.rects['.sheet'];
        const isPrompt = await page.locator('body').getAttribute('data-stage') === 'prompt';
        if (!isPrompt) {
          expect(Math.abs(composer.x - reading.x)).toBeLessThanOrEqual(1);
          expect(Math.abs(composer.x + composer.width - reading.x - reading.width)).toBeLessThanOrEqual(1);
        }
        if (width === 1440 && !open) {
          expect(Math.abs(composer.width - 720)).toBeLessThanOrEqual(2);
        }
        if (open) {
          expect(g.rects['.files-panel'].x).toBeGreaterThanOrEqual(g.rects['.composer'].x+g.rects['.composer'].width);
          if (content === 'file') await expect(page.locator('.file-preview')).toContainText('Electron + Python agent.');
        }
      }
    }
    if (content === 'file') {
      await page.evaluate(() => setSide(true));
      for (let count = 0; count < 3; count++) {
        await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1098, 768));
        await expect(page.locator('#side-toggle')).toHaveAttribute('aria-expanded', 'false');
        await page.locator('#side-toggle').click();
        await expect(page.locator('#side-status')).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(page.locator('#side-toggle')).toBeFocused();
        expect(await page.evaluate(() => localStorage.getItem('feiyu.side'))).toBe('on');
        await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1102, 768));
        await expect(page.locator('#side-toggle')).toHaveAttribute('aria-expanded', 'true');
      }
    }
  } catch (error) {
    await retainLayout(page,`${content}-layout-failure`);
    throw error;
  } finally {
    await page.locator('#input').fill('');
    await application.evaluate(({BrowserWindow},size) => BrowserWindow.getAllWindows()[0].setContentSize(...size),original);
  }
  console.log(`PASS ordinary input/Send hit testing, preview on/off (${content}), five window sizes; device scale recorded`);
}

export async function checkZoom(application, page) {
  const original = await application.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    return { size: window.getContentSize(), zoom: window.webContents.getZoomFactor() };
  });
  const baseDpr = await page.evaluate(() => devicePixelRatio);
  const reports = [];
  const file = page.locator('.files-panel');
  const input = page.locator('#input');
  const settle = () => page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  try {
    await page.getByRole('button', { name: 'fixtures', exact: true }).click();
    await file.getByRole('button', { name: 'wide.txt', exact: true }).click();
    await expect(page.locator('#file-preview')).toContainText('very long line');
    for (const zoom of [1, 1.25, 1.5]) {
      const native = await application.evaluate(({ app, BrowserWindow, screen }, zoom) => {
        const window = BrowserWindow.getAllWindows()[0];
        window.setContentSize(1440, 920);
        window.webContents.setZoomFactor(zoom);
        const display = screen.getDisplayMatching(window.getBounds());
        return { platform: process.platform, electron: process.versions.electron,
          displayScaleFactor: display.scaleFactor, refreshRate: display.displayFrequency,
          gpu: app.getGPUFeatureStatus(), zoomFactor: window.webContents.getZoomFactor(), dip: window.getContentSize() };
      }, zoom);
      await expect.poll(() => page.evaluate(() => devicePixelRatio)).toBeCloseTo(baseDpr * zoom, 3);
      await input.fill('中文 𠮷 😀 👩🏽‍💻 é\n' + '下一行 '.repeat(400));
      await input.click();
      await page.locator('#send').click({ trial: true });
      await settle();
      const geometry = await page.evaluate(() => {
        const rect = selector => document.querySelector(selector).getBoundingClientRect().toJSON();
        const root = document.documentElement;
        const preview = document.querySelector('#file-preview');
        const grid = getComputedStyle(document.body);
        return { innerWidth, innerHeight, dpr: devicePixelRatio, clientWidth: root.clientWidth, scrollWidth: root.scrollWidth,
          columns: grid.gridTemplateColumns, composer: rect('.composer'), input: rect('#input'),
          panel: rect('.files-panel'), preview: rect('#file-preview'), previewScrollWidth: preview.scrollWidth,
          previewClientWidth: preview.clientWidth, sheetWidth: document.querySelector('.sheet').clientWidth };
      });
      expect(geometry.scrollWidth).toBe(geometry.clientWidth);
      // DOMRect coordinates can round slightly above the integer viewport at fractional DPI.
      expect(geometry.panel.right).toBeLessThanOrEqual(geometry.innerWidth + 0.5);
      expect(geometry.preview.right).toBeLessThanOrEqual(geometry.panel.right - 9);
      expect(geometry.previewScrollWidth).toBeGreaterThan(geometry.previewClientWidth);
      expect(geometry.composer.right).toBeLessThan(geometry.preview.left);
      expect(geometry.input.height).toBeLessThanOrEqual(Math.ceil(geometry.innerHeight * .22));
      const shot = 'stargaze-native-zoom-' + Math.round(zoom * 100) + '.png';
      const png = await page.screenshot({ path: path.join(root, shot), animations: 'disabled' });
      reports.push({ ...native, ...geometry, screenshot: shot, screenshotPixels: [png.readUInt32BE(16), png.readUInt32BE(20)] });
    }
    await application.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      window.webContents.setZoomFactor(1);
      window.setContentSize(800, 560);
    });
    await expect.poll(async () => {
      const size = await page.evaluate(() => [innerWidth, innerHeight]);
      return Math.max(Math.abs(size[0] - 800), Math.abs(size[1] - 560));
    }).toBeLessThanOrEqual(process.platform === 'win32' ? 2 : 0);
    const baseWidth = await page.evaluate(() => innerWidth);
    for (const width of [760, 759]) {
      await application.evaluate(({ BrowserWindow }, zoom) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(zoom), baseWidth / width);
      await expect.poll(async () => {
        const actual = await page.evaluate(() => innerWidth);
        if (actual === width) return actual;
        await application.evaluate(({ BrowserWindow }, ratio) => {
          const wc = BrowserWindow.getAllWindows()[0].webContents;
          wc.setZoomFactor(wc.getZoomFactor() * ratio);
        }, actual / width);
        return await page.evaluate(() => innerWidth);
      }).toBe(width);
      await settle();
      const g = await page.evaluate(() => ({
        fileTrack: getComputedStyle(document.body).getPropertyValue('--file-track'),
        filePosition: getComputedStyle(document.querySelector('.files-panel')).position,
        inert: document.querySelector('#conversation').inert,
      }));
      expect(g.filePosition).toBe(width === 759 ? 'fixed' : 'static');
      expect(g.inert).toBe(width === 759);
      if (width === 759) expect(g.fileTrack.trim()).toBe('0px');
      else await input.click({ trial: true });
      reports.push({ breakpoint: width, ...g });
    }
    await page.keyboard.press('Escape');
    await expect(file).toBeHidden();
    await expect(page.locator('body[data-floating="1"]').count().then(n => n ? input : page.locator('#act-files')).then(l => l)).toBeDefined();
    if (await page.locator('body').getAttribute('data-floating') === '1') await expect(input).toBeFocused();
    else await expect(page.locator('#act-files')).toBeFocused();
    await fs.writeFile(path.join(root, 'stargaze-native-zoom.json'), JSON.stringify(reports, null, 2));
  } finally {
    await application.evaluate(({ BrowserWindow }, previous) => {
      const window = BrowserWindow.getAllWindows()[0];
      window.webContents.setZoomFactor(previous.zoom);
      window.setContentSize(...previous.size);
    }, original);
    await input.fill('');
    if (!await file.isVisible()) await page.locator('#act-files').click();
    await file.getByRole('button', { name: '关闭 fixtures/wide.txt', exact: true }).click();
    await file.getByRole('button', { name: '上一级目录' }).click();
    await file.getByRole('button', { name: 'README.md', exact: true }).click();
  }
  console.log('PASS: Electron zoom 100/125/150%, 759/760 boundaries, contained long preview');
}

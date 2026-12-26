import { createHash } from 'node:crypto';
import { expect } from '@playwright/test';
import { releaseFixture } from './update-fixture.mjs';
import { resize } from './stargaze-ui.mjs';

const panelFor = page => page.getByRole('region', { name: '软件更新' });
const checkFor = page => page.locator('#update-check-slot button');

async function manualCheck(page) {
  const trigger = await page.locator('#side-status').isVisible() ? '#side-status' : '#bar-status';
  await page.locator(trigger).click();
  await expect(checkFor(page)).toBeEnabled();
  await checkFor(page).click();
}

export async function injectUpdate(application, payload) {
  await application.evaluate(({ BrowserWindow }, event) => {
    BrowserWindow.getAllWindows()[0].webContents.send('feiyu://update', event);
  }, payload);
}

export async function checkUpdateFailure(application, page) {
  await application.evaluate(({ net }) => {
    net.fetch = async () => { throw new Error('Synthetic offline response'); };
    delete process.env.FEIYU_DISABLE_UPDATE_CHECK;
  });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.reload();
  const panel = panelFor(page);
  await expect(page.locator('#s-ver')).not.toHaveText('—', { timeout: 30000 });
  await expect(panel).toHaveCount(0);
  await manualCheck(page);
  await expect(panel.getByRole('alert')).toContainText('暂时无法检查更新，请稍后重试');
  await expect(panel.getByRole('button', { name: '重试' })).toBeEnabled();
  await expect(page.locator('#input')).toBeEditable();
  await page.keyboard.press('Escape');
  await expect(page.locator('#update-details')).toBeHidden();
  await expect(panel.getByRole('button', { name: /更新失败/ })).toHaveAttribute('aria-expanded', 'false');
  console.log('PASS: automatic failure is quiet; manual failure can be collapsed and retried');
}

export async function checkUpdateNotice(application, page) {
  const original = await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getContentSize());
  const fixture = releaseFixture('99.0.0');
  for (const asset of fixture.assets) asset.digest = 'sha256:' + createHash('sha256').update(Buffer.alloc(asset.size)).digest('hex');
  await application.evaluate(({ net, shell }, release) => {
    const now = Date.now.bind(Date);
    globalThis.advanceUpdateClock = (ms = 31_000) => {
      globalThis.updateClockOffset = (globalThis.updateClockOffset || 0) + ms;
    };
    Date.now = () => now() + (globalThis.updateClockOffset || 0);
    globalThis.advanceUpdateClock();
    globalThis.updateResponse = release;
    net.fetch = async url => String(url).includes('/releases/download/') ? new Response(new Uint8Array(100))
      : ({ ok: true, json: async () => globalThis.updateResponse });
    shell.openExternal = async url => { globalThis.__updateOpenedURL = url; };
    delete process.env.FEIYU_DISABLE_UPDATE_CHECK;
  }, fixture);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.reload();
  const panel = panelFor(page);
  await expect(panel.getByRole('status')).toContainText('发现新版本 99.0.0');
  const inApp = await panel.getByRole('button', { name: '立即更新' }).count() > 0;
  const action = inApp ? '立即更新' : '下载更新';
  for (const [width, height] of [[1440, 920], [800, 560]]) {
    await resize(application, page, width, height);
    await expect(page.locator('body')).toHaveAttribute('data-side', 'on');
    await expect(page.locator('#update-details')).toBeVisible();
    for (const theme of ['light', 'dark']) {
      await page.evaluate(value => setTheme(value), theme);
      await panel.getByRole('button', { name: action }).click({ trial: true });
      const geometry = await page.evaluate(() => {
        const card = $('update-details').getBoundingClientRect();
        const side = $('side').getBoundingClientRect();
        return { left: card.left - side.left, right: side.right - card.right,
          position: getComputedStyle($('update-details')).position,
          statusGap: $('side-status').getBoundingClientRect().top - card.bottom };
      });
      expect(geometry.left).toBeGreaterThan(0);
      expect(geometry.right).toBeGreaterThan(0);
      expect(geometry.statusGap).toBeGreaterThanOrEqual(0);
      expect(geometry.position).toBe('static');
      await page.screenshot({ path: `test-results/stargaze-update-${theme}-${width}x${height}.png`, animations: 'disabled' });
    }
  }
  await resize(application, page, ...original);
  await panel.getByRole('button', { name: '稍后' }).click();
  await expect(panel).toHaveCount(0);
  await page.reload();
  await expect(panel).toHaveCount(0);
  await manualCheck(page);
  await expect(panel.getByRole('status')).toContainText('发现新版本 99.0.0');
  await panel.getByRole('button', { name: '更新说明' }).click();
  await expect.poll(() => application.evaluate(() => globalThis.__updateOpenedURL))
    .toBe('https://github.com/feiyuzeng2006/Biscuit/releases/tag/desktop-v99.0.0');
  if (inApp) {
    const mirror = panel.getByRole('checkbox', { name: /gh-proxy/ });
    await expect(mirror).not.toBeChecked();
    await mirror.check();
    await expect(mirror).toBeChecked();
    await panel.getByRole('button', { name: action }).click();
    await expect(panel.getByRole('button', { name: '重启并更新' })).toBeVisible();
    await page.reload();
    await expect(panel.getByRole('button', { name: '重启并更新' })).toBeVisible();
  } else {
    await panel.getByRole('button', { name: action }).click();
    const filename = process.platform === 'win32' ? 'Biscuit.Setup.99.0.0.exe'
      : await application.evaluate(() => process.execPath === '/opt/Biscuit/feiyu-desktop' && !process.env.APPIMAGE)
        ? 'feiyu-desktop_99.0.0_amd64.deb' : 'Biscuit-99.0.0.AppImage';
    await expect.poll(() => application.evaluate(() => globalThis.__updateOpenedURL))
      .toBe('https://github.com/feiyuzeng2006/Biscuit/releases/download/desktop-v99.0.0/' + filename);

    const transfer = (phase, extra) => injectUpdate(application, { phase, latest: fixture.tag_name.split('-v')[1], ...extra });
    for (const percent of [0, 42, 100]) {
      await transfer('downloading', { percent });
      const progress = panel.getByRole('progressbar');
      await expect(progress).toHaveAttribute('value', String(percent));
      await expect(panel.getByRole('status')).toContainText(`${percent}%`);
      if (percent === 42) {
        await page.screenshot({ path: 'test-results/stargaze-update-downloading.png' });
        await page.keyboard.press('Escape');
        await expect(progress).toBeHidden();
        await page.locator('#side-toggle').click();
        await expect(page.locator('#bar-status')).toBeVisible();
        await page.locator('#bar-status').click();
        await page.locator('#status-updates').click();
        await expect(progress).toHaveAttribute('value', '42');
      }
    }
    await transfer('ready');
    await expect(panel.getByRole('button', { name: '重启并更新' })).toBeVisible();
    await page.screenshot({ path: 'test-results/stargaze-update-ready.png' });
    await page.keyboard.press('Escape');
    await expect(panel.getByRole('button', { name: '重启并更新' })).toBeHidden();
    await panel.getByRole('button', { name: /更新已就绪/ }).click();
    await expect(panel.getByRole('button', { name: '重启并更新' })).toBeVisible();
    await transfer('installing');
    await expect(panel.getByRole('status')).toHaveText('正在安装更新');
    await expect(panel.getByRole('button', { name: '重启并更新' })).toHaveCount(0);
    await transfer('error', { message: '测试传输中断 ' + 'unexpected_error_'.repeat(50) });
    await expect(panel.getByRole('alert')).toContainText('测试传输中断');
    await expect(panel.getByText('发现新版本')).toHaveCount(0);
    expect(await page.locator('#update-details').evaluate(el => el.scrollWidth === el.clientWidth)).toBe(true);
    await injectUpdate(application, { phase: 'idle' });
    await application.evaluate(() => {
      globalThis.advanceUpdateClock();
      globalThis.updateResponse = { ...globalThis.updateResponse, tag_name: 'desktop-v99.0.1', assets: [] };
    });
    await manualCheck(page);
    await expect(panel.getByRole('status')).toContainText('暂无适用的安装包');
    await application.evaluate(({ app }) => {
      globalThis.advanceUpdateClock();
      globalThis.updateResponse = { ...globalThis.updateResponse, tag_name: 'desktop-v' + app.getVersion() };
    });
    await manualCheck(page);
    await expect(panel.getByRole('status')).toHaveText('当前已是最新版本');

  }
  console.log('PASS: release notice, four update screenshots, persisted dismissal, manual rediscovery and transfer states');
}

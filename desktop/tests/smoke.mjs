// Real Electron + Python + PTY integration. No provider requests or user config.
import { _electron as electron, expect } from '@playwright/test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkModelForm } from './model-form.mjs';
import { checkLayout, checkZoom, retainLayout } from './layout.mjs';
import { dialogueFixture } from './dialogue-fixture.mjs';
import { checkAppearance } from './appearance.mjs';
import { checkWelcome, checkFilesAndTerminal, checkExecution, resize } from './stargaze-ui.mjs';
import { checkUpdateFailure, checkUpdateNotice } from './update-ui.mjs';
const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'feiyu-desktop-test-'));
const workspace = path.join(temporary, 'workspace');
const other = path.join(temporary, 'other');
await fs.mkdir(workspace); await fs.mkdir(other);
await fs.writeFile(path.join(workspace, 'README.md'), '# Feiyu Workbench\n\nElectron + Python agent.\n');
await fs.writeFile(path.join(other, 'second.txt'), 'Second workspace');
const localImage = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2XcAAAAASUVORK5CYII=', 'base64');
await fs.writeFile(path.join(workspace, 'out.png'), localImage);
await fs.writeFile(path.join(other, 'out.png'), localImage);
await fs.writeFile(path.join(workspace, 'summary.py'), 'visits = [26, 35, 48]\nprint(sum(visits))  # 109\n');
const fileFixtures = path.join(workspace, 'fixtures');
await fs.mkdir(fileFixtures);
await fs.writeFile(path.join(fileFixtures, 'wide.txt'), 'very long line '.repeat(500));
await fs.writeFile(path.join(fileFixtures, 'long.txt'), 'example line\n'.repeat(100_000) + 'last line');
for (let index = 1; index <= 9; ++index) await fs.writeFile(path.join(fileFixtures, 'item-' + index + '.txt'), 'File ' + index);
await fs.mkdir(path.join(temporary, 'config'), { recursive: true });
const env = { ...process.env, FEIYU_DISABLE_UPDATE_CHECK: '1', HOME: temporary, XDG_CONFIG_HOME: path.join(temporary, 'config'),
  XDG_STATE_HOME: path.join(temporary, 'state'), XDG_DATA_HOME: path.join(temporary, 'data'),
  FEIYU_BIN: process.env.FEIYU_TEST_EXECUTABLE ? '/nonexistent-backend-override' : path.join(desktop, 'build/backend', process.platform === 'win32' ? 'feiyu-backend.exe' : 'feiyu-backend'), SHELL: '/bin/sh' };
if (process.platform === 'win32') {
  env.USERPROFILE = temporary; env.FEIYU_TEST_MARKER = 'OK';
  env.APPDATA = path.join(temporary, 'AppData', 'Roaming');
  env.LOCALAPPDATA = path.join(temporary, 'AppData', 'Local');
  await fs.mkdir(env.APPDATA, { recursive: true });
  await fs.mkdir(env.LOCALAPPDATA, { recursive: true });
}
const fixture = await dialogueFixture();
const config = path.join(temporary, 'config', 'feiyu');
await fs.mkdir(config, {recursive:true});
await fs.writeFile(path.join(config, 'models.json'), JSON.stringify({offline:{kind:'openai',model:'offline',key:'synthetic-not-a-key',base_url:fixture.url}}));
await fs.writeFile(path.join(config, 'state.json'), JSON.stringify({last:'offline'}));
delete env.ELECTRON_RUN_AS_NODE;
let application, page;
try {
  const launch = (resume = false) => electron.launch({
    ...(process.env.FEIYU_TEST_EXECUTABLE ? { executablePath: process.env.FEIYU_TEST_EXECUTABLE } : {}),
    args: [...(process.env.FEIYU_TEST_EXECUTABLE ? [] : [desktop]), '-w', workspace, ...(resume ? ['--resume'] : []),
      ...(process.env.BISCUIT_HEADLESS ? ['--ozone-platform=headless', '--disable-gpu'] : []),
      ...(process.env.FEIYU_TEST_SCALE ? ['--force-device-scale-factor=' + process.env.FEIYU_TEST_SCALE] : [])], env, timeout: 30000,
  });
  application = await launch();
  page = await application.firstWindow();
  page.setDefaultTimeout(10000);
  const errors = [];
  const remoteRequests = new Set();
  function monitor(window) {
    window.on('pageerror', error => { errors.push(error.message); console.error('Renderer error:', error.stack); });
    window.on('console', message => {
      if (/Content Security Policy|unhandled/i.test(message.text())) errors.push(message.text());
    });
    window.on('request', request => {
      if (/^https?:/.test(request.url())) remoteRequests.add(request.url());
    });
  }
  monitor(page);
  await expect(page.locator('#s-ver')).not.toHaveText('—', { timeout: 30000 });
  expect(await page.evaluate(() => window.feiyuDesktop.core.invoke('shown'))).toBe(true);
  await expect(page.locator('#startup')).toHaveCount(0);
  await expect(page.locator('#input')).toBeFocused();
  await expect(page.locator('.backend-error')).toHaveCount(0);
  await expect(page.locator('.files-panel')).toBeHidden();
  await expect(page.locator('body')).toHaveAttribute('data-floating', '1');
  const startBounds = await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getBounds());
  const area = await application.evaluate(({ screen }) => screen.getPrimaryDisplay().workArea);
  // At high DPI a 1024px desktop can be only 512 DIP wide. Check both the
  // actual available width and containment, independent of the main fitter.
  if (area.width > 1 && area.height > 1) {
    const expected = Math.min(744, area.width < 444 ? Math.min(420, area.width) : area.width - 24);
    expect(Math.abs(startBounds.width - expected)).toBeLessThanOrEqual(2);
    expect(startBounds.x).toBeGreaterThanOrEqual(area.x);
    expect(startBounds.x + startBounds.width).toBeLessThanOrEqual(area.x + area.width);
    expect(startBounds.y).toBeGreaterThanOrEqual(area.y);
    expect(startBounds.y + startBounds.height).toBeLessThanOrEqual(area.y + area.height);
  } else {
    expect(startBounds.width).toBe(744);
  }
  expect(startBounds.height).toBeGreaterThanOrEqual(124);
  expect(startBounds.height).toBeLessThanOrEqual(148);
  // Startup above uses the real monitor. The following split-pane fixtures
  // need up to 1440x920 DIP even when the Windows runner is 512 DIP wide.
  // Keep native scale, frame rounding, input handling and hit testing intact.
  async function prepareLayoutDisplay() {
    if (process.platform !== 'win32' || (area.width >= 1464 && area.height >= 944)) return;
    await application.evaluate(({ screen }) => {
      const match = screen.getDisplayMatching.bind(screen);
      screen.getDisplayMatching = rect => {
        const display = match(rect);
        return { ...display, workArea: { ...display.workArea, width: 1920, height: 1080 } };
      };
    });
  }
  if (area.width > 1 && area.width < 760) {
    await page.keyboard.press('Control+Shift+E');
    await expect(page.locator('#conversation')).toHaveAttribute('inert', '');
    await page.keyboard.press('Escape');
    await expect(page.locator('#input')).toBeEditable();
    await expect(page.locator('#conversation[inert]')).toHaveCount(0);
  }
  await prepareLayoutDisplay();
  await resize(application, page, 1440, 920);
  await checkWelcome(application, page);
  await checkLayout(application, page, 'empty');
  const thinking = page.locator('#thinking-control');
  const trigger = thinking.locator('.trigger');
  await expect(trigger).toHaveAttribute('aria-label', /默认/);
  await trigger.click();
  await thinking.getByRole('button', { name: 'Pro', exact: true }).click();
  await expect(trigger).toHaveAttribute('aria-label', /Pro/);
  await thinking.getByRole('button', { name: '默认', exact: true }).click();
  await expect(trigger).toHaveAttribute('aria-label', /默认/);
  await thinking.getByRole('button', { name: '日常', exact: true }).focus();
  await thinking.getByRole('button', { name: '日常', exact: true }).press('Escape');
  await expect(trigger).toBeFocused();
  await expect(thinking.locator('.pop')).toBeHidden();
  await page.locator('#input').fill('synthetic GUI 中文 😀 𠮷');
  await page.locator('#send').click();
  await expect(page.locator('body')).toContainText('GUI reply 1 中文 😀 𠮷', {timeout:30000});
  const sessionsRoot = path.join(temporary, 'state', 'feiyu', 'sessions');
  await expect.poll(async () => (await fs.readdir(sessionsRoot, {recursive:true})).filter(p => p.endsWith('.task.json')).length).toBe(1);
  const journal = (await fs.readdir(sessionsRoot, {recursive:true})).find(p => p.endsWith('.task.json'));
  const saved = JSON.parse(await fs.readFile(path.join(sessionsRoot, journal), 'utf8')).payload;
  await application.close();
  application = await launch(true);
  page = await application.firstWindow();
  await prepareLayoutDisplay();
  page.setDefaultTimeout(10000);
  monitor(page);
  await expect(page.locator('#startup')).toHaveCount(0, {timeout:15000});
  await expect(page.locator('#s-ver')).not.toHaveText('—', {timeout:30000});
  await expect(page.locator('body')).toContainText('GUI reply 1 中文 😀 𠮷', {timeout:30000});
  await page.evaluate(() => {
    window.thinkingWrites = [];
    window.originalSend = send;
    send = (message, ...args) => { if (message.op === 'thinking_level') thinkingWrites.push(message); return originalSend(message, ...args); };
  });
  await page.locator('#thinking-control .trigger').click();
  await expect(page.locator('#thinking-control .trigger')).toHaveAttribute('aria-label', /默认/);
  expect(await page.evaluate(() => thinkingWrites.length)).toBe(0);
  await page.locator('#thinking-control').getByRole('button', { name: 'Pro', exact: true }).click();
  expect(await page.evaluate(() => thinkingWrites.map(message => message.level))).toEqual(['xhigh']);
  await expect(page.locator('#thinking-control .trigger')).toHaveAttribute('aria-label', /Pro/);
  await fs.mkdir(path.join(desktop, 'test-results'), { recursive: true });
  await page.locator('#thinking-control .pop').screenshot({ path: path.join(desktop, 'test-results/thinking-pro.png') });
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.locator('#thinking-control .pop').screenshot({ path: path.join(desktop, 'test-results/thinking-pro-dark.png') });
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' });
  await page.locator('#input').fill('synthetic resumed 中文 😀 𠮷');
  await page.locator('#send').click();
  await expect(page.locator('body')).toContainText('GUI reply 2 中文 😀 𠮷', {timeout:30000});
  expect(fixture.requests).toHaveLength(2);
  expect(fixture.requests[0]).not.toHaveProperty('reasoning_effort');
  expect(fixture.requests[1].reasoning_effort).toBe('xhigh');
  await expect.poll(async () => JSON.parse(await fs.readFile(path.join(sessionsRoot, journal), 'utf8')).payload.budget.attempts).toBe(2);
  expect(JSON.parse(await fs.readFile(path.join(sessionsRoot, journal), 'utf8')).payload.session_id).toBe(saved.session_id);
  expect(fixture.requests[1].messages.filter(m => m.role === 'user').length).toBeGreaterThanOrEqual(2);
  console.log('PASS: actual GUI streamed synthetic conversation and durable session restore after actual application restart');
  if (!await page.locator('.files-panel').isVisible()) await page.locator('#act-files').click();
  const readme = page.locator('.files-list').getByRole('button', { name: 'README.md', exact: true });
  await expect(readme).toBeVisible();
  await readme.click();
  await expect(page.locator('.file-preview')).toContainText('Electron + Python agent.');
  await checkLayout(application, page, 'file');
  await checkZoom(application, page);
  const isolation = await page.evaluate(() => ({ require: typeof window.require, process: typeof window.process }));
  expect(isolation).toEqual({ require: 'undefined', process: 'undefined' });
  const denied = await page.evaluate(async () => {
    try { await window.feiyuDesktop.core.invoke('preview_file', { path: '../other/second.txt' }); return false; }
    catch { return true; }
  });
  expect(denied).toBe(true);
  await page.locator('#act-term').click();
  await page.waitForFunction(() => document.querySelector('.xterm-screen') !== null);
  await page.evaluate(() => {
    window.__terminalOutput = '';
    window.feiyuDesktop.event.listen('feiyu://term', event => { window.__terminalOutput += event.payload; });
  });
  // Await a successful PTY write, rather than racing the asynchronous shell startup.
  await expect.poll(async () => page.evaluate(async () => {
    try { await window.feiyuDesktop.core.invoke('term_write', { data: window.feiyuDesktop.platform === 'win32' ? "echo FEIYU_TERMINAL_%FEIYU_TEST_MARKER%\r" : "printf 'FEIYU_%s_OK\\n' TERMINAL\n" }); return true; }
    catch { return false; }
  })).toBe(true);
  await page.waitForFunction(() => window.__terminalOutput.includes('FEIYU_TERMINAL_OK'));
  await fs.mkdir(path.join(desktop, 'test-results'), { recursive: true });
  await page.screenshot({ path: path.join(desktop, 'test-results/workbench.png') });
  await checkFilesAndTerminal(application, page);
  await page.locator('#input').fill('切换失败后保留草稿');
  await page.evaluate(dir => goDesk(dir), path.join(workspace, 'missing'));
  await expect(page.locator('#input')).toHaveValue('切换失败后保留草稿');
  await expect(page.locator('#send')).toBeEnabled();
  await expect(page.locator('#desk-path')).toHaveAttribute('title', await fs.realpath(workspace));
  await expect(page.locator('.backend-error')).toHaveCount(0);
  await page.locator('#input').fill('');
  await page.evaluate(dir => goDesk(dir), other);
  await expect(page.locator('#desk-path')).toHaveAttribute('title', await fs.realpath(other));
  await expect(page.locator('.files-list').getByRole('button', { name: 'second.txt', exact: true })).toBeVisible();
  await expect(page.locator('.file-tabs')).toHaveCount(0);
  if (!await page.locator('#side-status').isVisible()) await page.locator('#side-toggle').click();
  await expect(page.locator('#side-status')).toBeVisible();
  await page.keyboard.press('Control+k');
  await expect(page.locator('#palette')).toBeVisible();
  await page.locator('#palette').getByRole('option', { name: /\/models/ }).click();
  await expect(page.locator('[data-icard-key="models"]')).toBeVisible();
  await checkModelForm(page);
  await checkAppearance(page);
  await expect(page.locator('#startup')).toHaveCount(0);
  // Test both a hidden, intentionally inert drawer and the full desktop.
  // The default display of headless Ozone is only 800 × 600.
  await resize(application, page, 800, 560);
  await expect(page.locator('#side[inert]')).toHaveCount(1);
  await expect(page.locator('#conversation[inert]')).toHaveCount(0);
  await resize(application, page, 1440, 920);
  await page.reload();
  await expect(page.locator('#startup')).toHaveCount(0);
  expect(await page.locator('#conversation[inert]').count()).toBe(0);
  if (!await page.locator('#side-status').isVisible()) await page.locator('#side-toggle').click();
  expect(await page.locator('[inert]').count()).toBe(0);
  expect(errors).toEqual([]);
  console.log('PASS: instant launch without startup splash, focus ready');
  if (await page.locator('.files-panel').isVisible()) await page.locator('#act-files').click();
  await checkExecution(application, page);
  // The timed benchmark toggles the files panel. Restore the sidebar before
  // deliberately testing the inline update notice at minimum window width.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  if (await page.locator('.files-panel').isVisible()) await page.locator('#act-files').click();
  await expect(page.locator('#act-files')).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('.files-panel')).toBeHidden();
  await expect(page.locator('#side-status')).toBeVisible();
  await checkUpdateFailure(application, page);
  await checkUpdateNotice(application, page);
  expect(errors).toEqual([]);
  expect([...remoteRequests]).toEqual([]);
  console.log('PASS: real backend, file preview, isolated renderer, path boundary, PTY, workspace switching, settings');
} catch (error) {
  try { await retainLayout(page, 'failure'); } catch {}
  try { console.error('Terminal display:', await page?.locator('.xterm-rows').innerText()); } catch {}
  try { console.error(await fs.readFile(path.join(temporary, 'state/feiyu/desktop.log'), 'utf8')); } catch {}
  throw error;
} finally {
  await application?.close();
  await fixture.close();
  await fs.rm(temporary, { recursive: true, force: true });
}

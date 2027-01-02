// Launcher entry, no saved configuration or project. The browser replacement
// only validates a locally generated authorization request, then declines.
// It never contacts an identity provider or creates a working credential.
import { _electron as electron, expect } from '@playwright/test';
import { checkAccessibility } from './a11y.mjs';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'biscuit-welcome-')));
const config = path.join(root, 'config');
const env = { ...process.env, HOME: root, XDG_CONFIG_HOME: config, XDG_CACHE_HOME: path.join(root, 'cache'),
  XDG_STATE_HOME: path.join(root, 'state'), XDG_DATA_HOME: path.join(root, 'data'), FEIYU_DISABLE_UPDATE_CHECK: '1',
  FEIYU_BIN: process.env.FEIYU_TEST_EXECUTABLE ? '/no-backend-override' :
    path.join(desktop, 'build/backend', process.platform === 'win32' ? 'feiyu-backend.exe' : 'feiyu-backend') };
delete env.ELECTRON_RUN_AS_NODE;
if (process.platform === 'win32') {
  env.USERPROFILE = root;
  env.APPDATA = path.join(root, 'AppData', 'Roaming');
  env.LOCALAPPDATA = path.join(root, 'AppData', 'Local');
  await fs.mkdir(env.APPDATA, {recursive:true});
}
const program = path.join(root, 'test-browser');
const denial = path.join(root, 'deny.cjs');
if (process.platform === 'linux') {
  await fs.writeFile(denial, [
    "const url = new URL(process.argv[2]); const query = url.searchParams;",
    "const callback = new URL(query.get('redirect_uri'));",
    "if (url.origin !== 'https://auth.openai.com' || url.pathname !== '/api/accounts/authorize' ||",
    "    query.get('client_id') !== 'dynamic_agent_client' || query.get('code_challenge_method') !== 'S256' ||",
    "    query.get('agent_name_hint') !== 'Biscuit' || callback.protocol !== 'http:' ||",
    "    callback.hostname !== '127.0.0.1' || callback.pathname !== '/auth/callback') process.exit(2);",
    "callback.searchParams.set('state', query.get('state')); callback.searchParams.set('error', 'access_denied');",
    "require('http').get(callback, res => { res.resume(); if (res.statusCode === 200)",
    "  require('fs').writeFileSync('declined.test', 'yes'); }).on('error', () => process.exit(1));",
  ].join('\n'));
  await fs.writeFile(program, '#!/bin/sh\nnode "$HOME/deny.cjs" "$1" >/dev/null 2>&1 &\nexit 0\n', {mode:0o700});
  env.BROWSER = program + ' %s';
}
const errors = [];
let app;
try {
  await fs.mkdir(config, {recursive:true});
  const packaged = process.env.FEIYU_TEST_EXECUTABLE;
  app = await electron.launch({ cwd: root, env, ...(packaged ? {executablePath: packaged} : {}),
    args:[...(packaged ? [] : [desktop]), ...(process.env.BISCUIT_HEADLESS ? ['--ozone-platform=headless', '--disable-gpu'] : [])] });
  const page = await app.firstWindow();
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (/^https?:/.test(request.url())) errors.push('remote request'); });
  await expect(page.locator('#startup')).toHaveCount(0, {timeout:15000});
  await expect(page.locator('#desk-path')).toHaveAttribute('title', root);
  await expect(page.locator('body')).toHaveAttribute('data-stage', 'prompt');
  await expect(page.locator('body')).toHaveAttribute('data-side', 'off');
  await expect(page.locator('#model')).toHaveText('连接模型');
  await expect(page.locator('.map-path')).toHaveCount(0);
  for (const name of ['dark', 'light']) {
    await page.evaluate(value => setTheme(value), name);
    const file = name === 'dark' ? 'biscuit-dark-first-use.png' : 'biscuit-first-use.png';
    await page.screenshot({ path:path.join(desktop, 'test-results', file), animations:'disabled' });
    await checkAccessibility(page, name + '-first-use');
  }
  await page.locator('#input').press('Control+p');
  await expect(page.getByRole('button',{name:'选择项目文件夹'})).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#nav-shelf')).toHaveCount(0);
  await expect(page.locator('#find-code')).toHaveCount(0);
  await expect(page.locator('#open-delivery')).toHaveCount(0);
  await expect(page.locator('#shelf')).toHaveCount(0);
  await expect(page.locator('#cmd-sheet')).toHaveCount(0);
  await expect(page.locator('#pass-stage')).toHaveCount(0);
  await page.locator('#input').fill('/models');
  await page.locator('#palette [role=option]').filter({ hasText: '/models' }).first().click();
  await expect(page.locator('[data-icard-key="models"]')).toBeVisible();
  await expect(page.locator('[data-icard-key="models"] .icard__title')).toHaveText('模型与接入');
  await page.getByRole('tab', {name:'ChatGPT 账户', exact:true}).click();
  await expect(page.getByRole('heading', {name:'我的模型'})).toBeVisible();
  const account = page.getByRole('button', {name:'Continue with ChatGPT'});
  await expect(account).toBeEnabled();
  for (const name of ['dark', 'light']) {
    await page.evaluate(value => setTheme(value), name);
    await checkAccessibility(page, name + '-model-hub-empty');
  }
  if (process.platform === 'linux') {
    await account.click();
    await expect(page.locator('.provider-warning')).toContainText('未完成授权', {timeout:10000});
    await expect.poll(() => fs.readFile(path.join(root, 'declined.test'), 'utf8').catch(() => '')).toBe('yes');
    const file = path.join(config, 'feiyu/chatgpt/accounts.json');
    expect(JSON.parse(await fs.readFile(file, 'utf8')).accounts).toEqual({});
    await expect(account).toBeEnabled();
  }
  await page.keyboard.press('Escape');
  await expect(page.locator('#model')).toHaveText('连接模型');
  const input = page.locator('#input');
  await page.locator('#file').setInputFiles({
    name:'notes.txt', mimeType:'text/plain', buffer:Buffer.from('Local draft only'),
  });
  const clip = page.locator('.clip[data-state=ready]');
  await expect(clip).toContainText('notes.txt');
  await input.fill('保留这份草稿，连接后再发送');
  await input.press('Enter');
  await page.getByRole('tab', {name:'ChatGPT 账户', exact:true}).click();
  await expect(account).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('保留这份草稿，连接后再发送');
  await expect(clip).toContainText('notes.txt');
  await expect(page.locator('#stream .block--you')).toHaveCount(0);
  expect(errors).toEqual([]);
  console.log('PASS first launch from home, empty settings, project choice, local browser denial on Linux');
} finally {
  await app?.close();
  await fs.rm(root, {recursive:true,force:true});
}


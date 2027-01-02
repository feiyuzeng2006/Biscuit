// Exercise the real Electron backend and a separate, disposable user profile.
import { _electron as electron, expect } from '@playwright/test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkAccessibility } from './a11y.mjs';
import { dialogueFixture } from './dialogue-fixture.mjs';
import { resize } from './stargaze-ui.mjs';

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'biscuit-sidebar-')));
const workspace = path.join(root, 'workspace');
const other = path.join(root, 'other');
const results = path.join(desktop, 'test-results');
const config = path.join(root, 'config', 'feiyu');
const packaged = process.env.FEIYU_TEST_EXECUTABLE;
const env = { ...process.env, HOME: root, XDG_CONFIG_HOME: path.dirname(config),
  XDG_STATE_HOME: path.join(root, 'state'), XDG_DATA_HOME: path.join(root, 'data'),
  XDG_CACHE_HOME: path.join(root, 'cache'), FEIYU_DISABLE_UPDATE_CHECK: '1',
  NO_PROXY: '127.0.0.1,localhost,::1', no_proxy: '127.0.0.1,localhost,::1',
  FEIYU_BIN: path.join(desktop, 'build/backend', process.platform === 'win32' ? 'feiyu-backend.exe' : 'feiyu-backend') };
delete env.ELECTRON_RUN_AS_NODE;
if (process.platform === 'win32') {
  env.USERPROFILE = root;
  env.APPDATA = path.join(root, 'AppData', 'Roaming');
  env.LOCALAPPDATA = path.join(root, 'AppData', 'Local');
  await fs.mkdir(env.APPDATA, { recursive: true });
  await fs.mkdir(env.LOCALAPPDATA, { recursive: true });
}
for (const dir of [workspace, other, results, config]) await fs.mkdir(dir, { recursive: true });
const fixture = await dialogueFixture();
await fs.writeFile(path.join(config, 'models.json'), JSON.stringify({
  offline: { kind: 'openai', model: 'offline', key: 'synthetic', base_url: fixture.url },
}));
await fs.writeFile(path.join(config, 'state.json'), JSON.stringify({ last: 'offline' }));

const errors = [];
let app, page;
async function launch(resume = false) {
  app = await electron.launch({ ...(packaged ? { executablePath: packaged } : {}),
    args: [...(packaged ? [] : [desktop]), '-w', workspace, ...(resume ? ['--resume'] : []),
      ...(process.env.BISCUIT_HEADLESS ? ['--ozone-platform=headless', '--disable-gpu'] : [])],
    env, timeout: 30000 });
  page = await app.firstWindow();
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  await expect(page.locator('#startup')).toHaveCount(0, { timeout: 15000 });
  await expect(page.locator('#s-ver')).not.toHaveText('—', { timeout: 15000 });
  if (await page.locator('body').getAttribute('data-side') !== 'on') await page.keyboard.press('Control+b');
  expect(await page.evaluate(() => window.feiyuDesktop.core.invoke('shown'))).toBe(true);
}
const button = (name, scope = page) => scope.getByRole('button', { name, exact: true });
const topic = name => page.locator('#topic-sections [data-topic]').filter({ has: button(name) });
const action = name => button(name, page.locator('#talk-actions'));
const nameInput = () => page.locator('#talk-name-input');
const talk = (name, scope = page.locator('#side-talks')) => scope.locator('.talk').filter({ has: button(name) });
async function menu(name, scope) {
  const more = button('会话操作', talk(name, scope));
  await more.focus();
  await more.click();
}
async function chat(message, scope) {
  await page.locator('#input').fill(message);
  await page.locator('#send').click();
  await expect(talk(message, scope)).toHaveAttribute('aria-current', 'true', { timeout: 30000 });
}
async function screen(name, sidebar = false) {
  for (const theme of ['light', 'dark']) {
    await page.evaluate(value => setTheme(value), theme);
    await checkAccessibility(page, `${theme}-sidebar-${name}`);
    if (sidebar) {
      await page.locator('#side').screenshot({ path: path.join(results, `biscuit-${theme}-sidebar-sections.png`), animations: 'disabled' });
      const fits = await page.evaluate(() => {
        const rect = selector => document.querySelector(selector).getBoundingClientRect();
        const head = rect('.side__head');
        const search = rect('#toggle-find');
        const add = rect('#new-section');
        const pinned = rect('#group-pinned');
        const topic = rect('#topic-sections');
        const recent = rect('#group-recent');
        const toggle = rect('[data-topic] .talk-group__toggle');
        const topicAdd = rect('[data-topic] .talk-group__action');
        return search.left >= head.left && search.right <= add.left && add.right <= head.right
          && pinned.bottom <= topic.top && topic.bottom <= recent.top && toggle.right <= topicAdd.left
          && document.querySelector('#side-talks').scrollWidth <= document.querySelector('#side-talks').clientWidth;
      });
      expect(fits).toBe(true);
    }
  }
  await page.evaluate(() => setTheme('light'));
}

const original = 'Attention notes';
const renamed = 'Reading list';
const inTopic = 'Decoder experiments';
const ungrouped = 'Workspace planning';
const pinTitle = 'Pinned scratchpad';
try {
  await launch();
  await resize(app, page, 1100, 730);
  const recent = () => page.locator('#group-recent');
  const pinned = () => page.locator('#group-pinned');
  await chat(original, recent());
  await expect(recent().locator('.group__head')).toHaveText('今天');
  await button('新建分区').click();
  await expect(nameInput()).toBeFocused();
  await screen('create');
  await nameInput().fill('a'.repeat(100));
  await expect(nameInput()).toHaveValue('a'.repeat(80));
  await nameInput().fill('   ');
  await expect(button('保存')).toBeDisabled();
  await nameInput().press('Escape');
  await expect(button('新建分区')).toBeFocused();
  await button('新建分区').click();
  await nameInput().fill('  Transformer  ');
  await nameInput().press('Enter');
  await expect(button('新建分区')).toBeFocused();
  const transformer = () => topic('Transformer');
  const toggle = () => button('Transformer', transformer());
  await expect(toggle()).toHaveAttribute('aria-expanded', 'true');
  await expect(transformer().getByText('暂无会话')).toBeVisible();

  await menu(original);
  await action('移到「Transformer」').click();
  await expect(talk(original, transformer())).toBeVisible();
  await menu(original, transformer());
  await action('重命名').click();
  await screen('rename');
  await nameInput().fill('  ' + renamed + '  ');
  await nameInput().press('Enter');
  await expect(button('会话操作', talk(renamed))).toBeFocused();
  await toggle().click();
  await expect(toggle()).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle()).toHaveAttribute('aria-description', '包含当前会话');
  await expect(transformer().locator('.talk-group__dot')).toBeVisible();
  await expect(transformer().locator('.talks')).toBeHidden();

  await button('搜索会话').click();
  await page.locator('#find').fill(renamed);
  await expect(toggle()).toHaveAttribute('aria-expanded', 'true');
  await expect(talk(renamed, transformer())).toBeVisible();
  await screen('search');
  await page.locator('#find').fill('transformer');
  await expect(talk(renamed, transformer())).toBeVisible();
  await page.locator('#find').fill('no matches');
  await expect(page.locator('#talk-search-empty')).toBeVisible();
  await page.locator('#find').press('Escape');
  await expect(button('搜索会话')).toBeFocused();
  await expect(toggle()).toHaveAttribute('aria-expanded', 'false');

  const oldTalk = await page.evaluate(() => currentTalk);
  await button('在「Transformer」新建会话').click();
  await expect(toggle()).toHaveAttribute('aria-expanded', 'true');
  await expect.poll(() => page.evaluate(() => currentTalk)).not.toBe(oldTalk);
  await page.reload();
  await expect(button('新建分区')).toBeEnabled();
  await chat(inTopic, transformer());
  // Interleave the intents before the backend can respond to either request.
  await page.evaluate(() => {
    document.querySelector('#topic-sections .talk-group__action').click();
    document.querySelector('#new-talk').click();
  });
  await chat(ungrouped, recent());
  await button('最近').click();
  await expect(recent().locator('#talks')).toBeHidden();
  await expect(recent().locator('.talk-group__dot')).toBeVisible();
  await expect(button('最近')).toHaveAttribute('aria-expanded', 'false');
  await button('最近').click();
  await expect(talk(ungrouped)).toBeVisible();
  // Opening an existing chat cancels the pending target as well.
  await page.evaluate(() => {
    document.querySelector('#topic-sections .talk-group__action').click();
    document.querySelector('#talks .talk__main').click();
  });
  await expect(talk(ungrouped)).toHaveAttribute('aria-current', 'true');

  await button('新建会话').click();
  await chat(pinTitle, recent());
  await menu(pinTitle);
  await action('置顶').click();
  await expect(talk(pinTitle, pinned())).toBeVisible();
  await button('已置顶').click();
  await expect(talk(pinTitle)).toBeHidden();
  await expect(pinned().locator('.talk-group__dot')).toBeVisible();
  await button('已置顶').click();
  await expect(talk(pinTitle, pinned())).toBeVisible();

  await button(inTopic, transformer()).click();
  await expect(talk(inTopic)).toHaveAttribute('aria-current', 'true');
  await toggle().click();
  await screen('collapsed', true);
  await toggle().click();
  await menu(renamed, transformer());
  await screen('session-menu');
  await page.keyboard.press('Escape');
  await expect(button('会话操作', talk(renamed))).toBeFocused();
  await button('分区操作', transformer()).click();
  await screen('section-menu');
  await action('重命名分区').click();
  await nameInput().fill('Architecture');
  await nameInput().press('Enter');
  await expect(button('Architecture')).toBeVisible();

  await menu(ungrouped);
  await action('移到新分区…').click();
  await nameInput().fill('Scratch');
  await nameInput().press('Enter');
  await expect(talk(ungrouped, topic('Scratch'))).toBeVisible();
  await menu(ungrouped, topic('Scratch'));
  await action('移出分区').click();
  await expect(talk(ungrouped, recent())).toBeVisible();
  await button('Architecture').click();
  await button('最近').click();

  await app.close();
  await launch(true);
  await expect(button('Architecture')).toHaveAttribute('aria-expanded', 'false');
  await expect(button('最近')).toHaveAttribute('aria-expanded', 'false');
  await expect(talk(pinTitle, pinned())).toBeVisible();
  await button('Architecture').click();
  await expect(talk(renamed, topic('Architecture'))).toBeVisible();
  await expect(talk(inTopic, topic('Architecture'))).toBeVisible();
  await button('Architecture').click();

  // The backend and renderer both switch workspaces, even with malformed storage.
  await page.evaluate(dir => localStorage.setItem('feiyu.talk-organization:' + dir, '{'), other);
  await page.evaluate(dir => goDesk(dir), other);
  await expect(page.locator('#desk-path')).toHaveText('other');
  await expect(button('Architecture')).toHaveCount(0);
  await expect(page.locator('.talk')).toHaveCount(0);
  await button('新建分区').click();
  await nameInput().fill('Other workspace');
  await nameInput().press('Enter');
  await expect(button('Other workspace')).toBeVisible();
  await page.evaluate(dir => goDesk(dir), workspace);
  await expect(button('Other workspace')).toHaveCount(0);
  await expect(button('Architecture')).toHaveAttribute('aria-expanded', 'false');
  await expect(button('最近')).toHaveAttribute('aria-expanded', 'false');

  await button('分区操作', topic('Architecture')).click();
  await action('删除分区').click();
  await screen('delete-section');
  const confirmation = page.locator('#confirm-delete');
  await expect(confirmation).toContainText('其中的会话将移到最近');
  await confirmation.press('Escape');
  await expect(button('分区操作', topic('Architecture'))).toBeFocused();
  await button('分区操作', topic('Architecture')).click();
  await action('删除分区').click();
  await button('删除', confirmation).click();
  await expect(button('新建分区')).toBeFocused();
  await expect(button('Architecture')).toHaveCount(0);
  await button('最近').click();
  await expect(talk(inTopic, recent())).toBeVisible();
  await expect(talk(renamed, recent())).toBeVisible();
  await expect(talk(ungrouped, recent())).toBeVisible();

  await menu(renamed);
  await action('重命名').click();
  await nameInput().fill('');
  await nameInput().press('Enter');
  await expect(talk(original)).toBeVisible();
  await menu(original);
  await action('重命名').click();
  await nameInput().fill(renamed);
  await nameInput().press('Enter');
  await menu(renamed);
  await action('移到「Scratch」').click();
  await menu(renamed, topic('Scratch'));
  await action('删除').click();
  await button('删除', confirmation).click();
  await expect(talk(renamed)).toHaveCount(0);
  const stored = await page.evaluate(dir => JSON.parse(localStorage.getItem('feiyu.talk-organization:' + dir)), workspace);
  expect(stored.titles).toEqual({});
  expect(stored.membership).toEqual({});
  expect(errors).toEqual([]);
  console.log('PASS: sidebar sections, search, pending new chats, independent workspace persistence, deletion and both themes');
} finally {
  await app?.close();
  await fixture.close();
  await fs.rm(root, { recursive: true, force: true });
}

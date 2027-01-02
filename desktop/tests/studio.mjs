// Exercise the actual preload, stdio backend and file preview. The test
// project contains local source copies only. No user sessions or credentials.
import { _electron as electron, expect } from '@playwright/test';
import { checkAccessibility } from './a11y.mjs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resize } from './stargaze-ui.mjs';
import { dialogueFixture } from './dialogue-fixture.mjs';
import { checkTask, codingTurn } from './task-ui.mjs';

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'biscuit-navigator-'));
const workspace = path.join(tmp, 'Biscuit');
const config = path.join(tmp, 'config', 'feiyu');
const result = path.join(desktop, 'test-results');
const bin = path.join(tmp, 'bin');
const env = { ...process.env, HOME: tmp, XDG_CONFIG_HOME: path.dirname(config), XDG_STATE_HOME: path.join(tmp, 'state'),
  XDG_DATA_HOME: path.join(tmp, 'data'), XDG_CACHE_HOME: path.join(tmp, 'cache'),
  FEIYU_DISABLE_UPDATE_CHECK: '1',
  FEIYU_BIN: path.join(desktop, 'build/backend', process.platform === 'win32' ? 'feiyu-backend.exe' : 'feiyu-backend'), SHELL: '/bin/sh' };
if (process.platform !== 'win32') env.PATH = bin + path.delimiter + process.env.PATH;
delete env.ELECTRON_RUN_AS_NODE;
if (process.platform === 'win32') {
  env.USERPROFILE = tmp;
  env.APPDATA = path.join(tmp, 'AppData', 'Roaming');
  env.LOCALAPPDATA = path.join(tmp, 'AppData', 'Local');
  await fs.mkdir(env.APPDATA, { recursive: true });
  await fs.mkdir(env.LOCALAPPDATA, { recursive: true });
}
for (const d of [workspace, config, result, bin]) await fs.mkdir(d, { recursive: true });
for (const dir of ['feiyu', 'tests', 'desktop/electron', 'desktop/renderer', 'desktop/ui', 'desktop/tests']) {
  const source = path.join(desktop, '..', dir);
  const output = path.join(workspace, dir);
  await fs.mkdir(output, { recursive: true });
  for (const item of await fs.readdir(source, { withFileTypes: true }))
    if (item.isFile() && /\.(py|m?js|cjs|jsx|css|html)$/.test(item.name)) {
      await fs.copyFile(path.join(source, item.name), path.join(output, item.name));
    }
}
execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: workspace, env });
if (process.platform !== 'win32') {
  env.ANTHROPIC_API_KEY = 'client-choice-fixture';
  env.OPENAI_API_KEY = 'different-client-fixture';
  await fs.writeFile(path.join(bin, 'claude'), [
    '#!/bin/sh',
    '[ -z "$OPENAI_API_KEY" ] || exit 93',
    'if [ "$ANTHROPIC_API_KEY" = "client-choice-fixture" ]; then echo "profile inherited"; else echo "profile local"; fi',
    'echo "Biscuit fixture live"',
    'while read -r line; do echo "fixture-input $line"; done',
  ].join('\n') + '\n', { mode: 0o700 });
}
const gatewayToken = 'biscuit_' + 'a'.repeat(64);
const checkoutToken = 'biscuit_' + 'b'.repeat(64);
const orderId = '949aeeb5-f516-41dd-b4c2-85c554652350';
const claimSecret = 'c'.repeat(64);
const checkoutUrl = 'https://afdian.com/order/create?remark=' + orderId;
const pendingKey = 'biscuit-gateway-pending-order';
const purchasePlans = [
  { plan_key:'starter', plan_name:'轻量档 · Starter', limit_usd:2, cny:19, days:30 },
  { plan_key:'pro', plan_name:'主力档 · Pro', limit_usd:5.30, cny:49, days:30 },
  { plan_key:'max', plan_name:'重度档 · Max', limit_usd:11, cny:99, days:30 },
];
let claimCount = 0;
const orders = [];
const catalog = [
  {id:'openai/gpt-fixture', name:'GPT fixture', vision:true, tools:true, context_length:100000},
  {id:'anthropic/claude-fixture', name:'Claude fixture', vision:true, tools:true, context_length:200000},
  ...Array.from({length:85}, (_, index) => ({id:'deepseek/fixture-' + index, tools:true})),
];
let paid;
let checkoutCatalogReady = false;
const fixture = await dialogueFixture(codingTurn, (url, headers) => {
  if (url === '/v1/plans') return { plans:purchasePlans, checkout_enabled:true, provider:'afdian' };
  const checkout = headers.authorization === 'Bearer ' + checkoutToken;
  if (!checkout && headers.authorization !== 'Bearer ' + gatewayToken) return null;
  if (url === '/v1/models') return !checkout || checkoutCatalogReady ? {data:catalog} : null;
  if (url === '/v1/quota') return {plan:checkout ? '重度档 · Max' : 'Biscuit Test',
    limit_usd:checkout ? 11 : 10, used_usd:checkout ? 0 : 2.5, remaining_usd:checkout ? 11 : 7.5,
    expires_at:'2099-01-01T00:00:00Z', status:'active'};
  return null;
}, (url, payload) => {
  if (url === '/v1/orders') {
    const plan = purchasePlans.find(row => row.plan_key === payload.plan_key);
    if (!plan) return null;
    orders.push(plan.plan_key);
    return { ...plan, order_id:orderId, claim_secret:claimSecret, provider:'afdian',
      checkout_url:checkoutUrl, expires_at:new Date(Date.now() + 7_200_000).toISOString() };
  }
  if (url === '/v1/orders/claim' && payload.order_id === orderId && payload.claim_secret === claimSecret) {
    claimCount++;
    return paid ?? { status:'pending' };
  }
  return null;
});
const paidClaim = () => {
  const response = Promise.withResolvers();
  paid = response.promise;
  return () => {
    response.resolve({
      status:'claimed', token:checkoutToken, plan_key:'max', plan:'重度档 · Max', limit_usd:11, expires_at:'2099-01-01T00:00:00Z',
    });
    paid = { status:'claimed', token:null };
  };
};
const offline = { kind: 'openai', key: 'synthetic', model: 'local', base_url: fixture.url };
env.NO_PROXY = env.no_proxy = '127.0.0.1,localhost,::1';
const source = (await fs.readFile(path.join(workspace, 'feiyu', 'agent.py'), 'utf8')).split(/\r?\n/);
const useLine = source.findIndex(line => /^\s*def use_model\(/.test(line)) + 1;
expect(useLine).toBeGreaterThan(0);
await fs.writeFile(path.join(config, 'models.json'), JSON.stringify({ '本地模型': offline }));
await fs.writeFile(path.join(config, 'state.json'), JSON.stringify({ last: '本地模型' }));
const errors = [];
let app, page;
const settle = () => page.evaluate(async () => {
  await document.fonts.ready;
  await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
});
const shot = async name => {
  await settle();
  await page.screenshot({ path: path.join(result, 'biscuit-' + name + '.png'), animations: 'disabled' });
  if (name !== 'check-failure') await checkAccessibility(page, name);
  if (!/^(?:light-|dark-|check-failure)/.test(name)) {
    const preferred = await page.evaluate(() => theme());
    try {
      await page.evaluate(() => setTheme('dark'));
      await settle();
      await page.screenshot({ path:path.join(result, 'biscuit-dark-' + name + '.png'), animations:'disabled' });
      await checkAccessibility(page, 'dark-' + name);
    } finally {
      await page.evaluate(value => setTheme(value), preferred);
    }
  }
};
try {
  const packaged = process.env.FEIYU_TEST_EXECUTABLE;
  app = await electron.launch({ ...(packaged ? { executablePath: packaged } : {}),
    args: [...(packaged ? [] : [desktop]), '-w', workspace, ...(process.env.BISCUIT_HEADLESS ? ['--ozone-platform=headless', '--disable-gpu'] : [])],
    env, timeout: 18000 });
  page = await app.firstWindow();
  page.setDefaultTimeout(6000);
  page.on('pageerror', e => { console.error(e); errors.push(e.message); });
  page.on('console', msg => { if (msg.type() === 'error') { errors.push(msg.text()); console.error(msg.text()); } });
  page.on('request', r => { if (/^https?:/.test(r.url())) errors.push(r.url()); });
  await expect(page.locator('#startup')).toHaveCount(0);
  await expect(page.locator('body')).toHaveAttribute('data-stage', 'prompt');
  await expect(page.locator('body')).toHaveAttribute('data-side', 'off');
  await expect(page.locator('#desk-path')).toHaveText('Biscuit');
  const runPalette = async (cmd) => {
    const box = page.locator('#input');
    await box.fill(cmd);
    await expect(page.locator('#palette')).toBeVisible();
    await page.locator('#palette [role=option]').filter({ hasText: cmd }).first().click();
  };
  await runPalette('/pass');
  await expect(page.locator('[data-icard-key="pass"]').getByRole('button', {name:'立即订阅', exact:true}).first()).toBeEnabled({ timeout: 15000 });
  await page.keyboard.press('Escape');
  await expect(page.locator('#input')).toBeFocused();
  await expect(page.locator('body')).toHaveAttribute('data-stage', 'prompt');
  for (const [width,height] of [[1440,920],[800,560],[1100,730]]) {
    await resize(app, page, width, height);
    for (const theme of ['light', 'dark']) {
      await page.evaluate(value => setTheme(value), theme);
      await shot(theme + '-' + width);
      const layout = await page.evaluate(() => {
        const box = document.querySelector('.composer__box').getBoundingClientRect();
        const area = conversation.getBoundingClientRect();
        return {
          centeredX: Math.abs((box.left + box.right) / 2 - (area.left + area.right) / 2),
          centeredY: Math.abs((box.top + box.bottom) / 2 - (area.top + area.bottom) / 2),
          areaHeight: area.height,
        };
      });
      expect(layout.centeredX).toBeLessThanOrEqual(2);
      expect(layout.centeredY).toBeLessThan(layout.areaHeight * 0.2);
    }
  }
  await resize(app, page, 1440, 920);
  await page.evaluate(() => setTheme('light'));
  await page.locator('#input').press('Control+p');
  const search = page.getByRole('combobox', { name: '文件、函数或关键词' });
  await search.fill('use_model');
  await expect(page.locator('#candidate-0 b')).toHaveText('use_model', { timeout: 15000 });
  await shot('code-search');
  await search.press('Enter');
  await expect(page.locator('.preview-text')).toHaveAttribute('data-line', String(useLine));
  const code = page.locator('.preview-text code');
  await expect(code).toHaveAttribute('data-highlighted', 'true');
  expect(await code.evaluate(node => node.childNodes.length)).toBe(1);
  expect(await code.evaluate(() => CSS.highlights.get('preview-keyword').size)).toBeGreaterThan(0);
  await shot('definition');
  await code.evaluate((node, line) => {
    const text = node.firstChild;
    const start = text.textContent.indexOf('def use_model(');
    const end = text.textContent.indexOf('\n', text.textContent.indexOf('\n', start) + 1) + 1;
    if (start < 0 || !end) throw Error('missing source around ' + line);
    window.getSelection().setBaseAndExtent(text, start, text, end);
  }, useLine);
  await page.getByRole('button', {name:'引用 ' + useLine + '–' + (useLine+1) + ' 行'}).click();
  await expect(page.locator('#input')).toHaveValue('@feiyu/agent.py:' + useLine + '-' + (useLine + 1) + ' ');
  await page.locator('#input').fill('');
  await page.getByRole('button', { name: '收起文件面板' }).click();
  const trace = [
    'Traceback (most recent call last):',
    '  File "feiyu/serve.py", line 312, in connect',
    '  File "feiyu/agent.py", line ' + useLine + ', in use_model',
    'ValueError: Unknown model',
  ].join('\n');
  const paste = (field, text) => field.evaluate((target, value) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', value);
    target.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  }, text);
  await page.locator('#input').click();
  await page.keyboard.press('Control+k');
  await expect(page.locator('#palette')).toBeVisible();
  await shot('command-palette');
  await page.keyboard.press('Escape');
  await runPalette('/theme');
  await expect(page.locator('[data-icard-key="setting-theme"]')).toBeVisible();
  await shot('inline-theme');
  await page.keyboard.press('Escape');
  await runPalette('/find');
  // Resizing the sheet can move a result under a stationary pointer and select it.
  await page.mouse.move(0, 0);
  await paste(search, trace);
  const pasted = page.getByRole('textbox', { name: '报错或问题描述' });
  await expect(pasted).toBeFocused();
  await expect(page.locator('#candidate-0 code')).toHaveText('报错位置 · L' + useLine);
  await expect(page.locator('#candidate-0 small')).toHaveText('feiyu/agent.py');
  await expect(page.locator('#candidate-1 small')).toHaveText('feiyu/serve.py');
  await shot('diagnostic');
  await resize(app, page, 800, 560);
  await expect(page.getByRole('button', {name: /引用该行/})).toBeInViewport({ ratio: 1 });
  const options = page.locator('#code-results [role=option]');
  const last = await options.count() - 1;
  expect(last).toBeGreaterThan(5);
  await pasted.press('ArrowUp');
  await expect(pasted).toHaveAttribute('aria-activedescendant', 'candidate-' + last);
  await expect(options.last()).toBeInViewport({ratio: 1});
  expect(await page.locator('#code-results').evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  await pasted.press('ArrowDown');
  await expect(pasted).toHaveAttribute('aria-activedescendant', 'candidate-0');
  await expect(options.first()).toBeInViewport({ratio: 1});
  await pasted.press('Shift+Enter');
  await expect(page.locator('#input')).toHaveValue('@feiyu/agent.py:' + useLine + ' ');
  await page.locator('#input').fill('');
  await page.locator('#input').press('Control+p');
  await paste(search, 'one\n' + 'line '.repeat(3000) + '\n' + trace);
  await expect(pasted).toHaveValue(/ValueError: Unknown model$/);
  await expect(page.getByText('内容过长，已保留开头和结尾')).toBeVisible();
  await page.getByRole('button', {name: '清除', exact: true}).click();
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('');
  await paste(search, trace);
  await expect(page.locator('#candidate-0 code')).toHaveText('报错位置 · L' + useLine);
  await pasted.press('Enter');
  await expect(page.locator('.preview-text')).toHaveAttribute('data-line', String(useLine));
  await expect(page.locator('#input')).toHaveValue('');
  await page.getByRole('button', { name: '收起文件面板' }).click();
  await resize(app, page, 1440, 920);
  await page.locator('#input').fill('检查');
  await page.locator('#input').press('End');
  await page.keyboard.press('Control+p');
  await search.fill('test_agent.py');
  await expect(page.locator('#candidate-0 small')).toHaveText('tests/test_agent.py');
  await search.press('Shift+Enter');
  await expect(page.locator('#input')).toHaveValue('检查 @tests/test_agent.py ');
  await page.locator('#input').fill('');
  await expect(page.locator('#connections')).toHaveCount(0);
  await page.locator('#model').click();
  await page.getByRole('button', {name:'管理模型…'}).click();
  const settings = page.locator('[data-icard-key="models"]');
  await expect(settings).toBeVisible();
  await expect(settings.locator('.icard__title')).toHaveText('模型与接入');
  const source = name => settings.getByRole('tab', {name, exact:true});
  await expect(page.getByRole('heading', {name:'我的模型'})).toBeVisible();
  await page.keyboard.press('Escape');
  await runPalette('/skills');
  const skillsCard = page.locator('[data-icard-key="catalog-skills"]');
  await expect(skillsCard.locator('.icard__title')).toHaveText('技能');
  await skillsCard.locator('.icard__search').fill('筛选值');
  await skillsCard.locator('.icard__close').click();
  await expect(skillsCard).toHaveCount(0);
  await runPalette('/models');
  await expect(settings).toBeVisible();
  await source('ChatGPT 账户').click();
  await expect(page.getByText('Continue with ChatGPT')).toBeVisible();
  await shot('subscriptions');
  await source('国内编程套餐').click();
  await expect(page.getByLabel('套餐密钥')).toBeVisible();
  await shot('plans');
  await page.keyboard.press('Escape');
  await runPalette('/clients');
  await expect(settings.locator('.icard__title')).toHaveText('官方客户端');
  await expect(page.locator('.client-list .provider-row')).toHaveCount(5);
  await shot('clients');
  if (process.platform !== 'win32') {
    const client = page.locator('.client-list .provider-row').filter({hasText:'Claude Code'});
    await expect(client).toContainText('启动');
    await client.click();
    const terminal = page.locator('.client-console .xterm-rows');
    await expect(page.locator('.client-choice')).not.toContainText('client-choice-fixture');
    await shot('client-choice');
    await page.getByRole('button', { name: /使用本机配置/ }).click();
    await expect(terminal).toContainText('Biscuit fixture live');
    await expect(terminal).toContainText('profile local');
    await shot('client-terminal');
    await page.keyboard.type('hello');
    await page.keyboard.press('Enter');
    await expect(terminal).toContainText('fixture-input hello');
    await page.keyboard.press('Escape');
    await expect(terminal).toBeVisible();
    await page.getByTitle('收起终端').click();
    await expect(settings).toBeVisible();
    await expect(client).toContainText('回到终端');
    await client.click();
    await expect(terminal).toContainText('fixture-input hello');
    await page.getByRole('button', {name:'结束',exact:true}).click();
    await page.getByRole('button', {name:'确认结束',exact:true}).click();
    await page.getByTitle('返回客户端列表').click();
    await expect(client).toContainText('启动');
    await client.click();
    await page.getByRole('button', { name: /沿用环境变量/ }).click();
    await expect(terminal).toContainText('profile inherited');
    await page.getByRole('button', {name:'结束',exact:true}).click();
    await page.getByRole('button', {name:'确认结束',exact:true}).click();
    await page.getByTitle('返回客户端列表').click();
  }
  await page.keyboard.press('Escape');
  await runPalette('/models');
  await source('国内编程套餐').click();
  const key = page.getByLabel('套餐密钥');
  const plan = page.locator('.plan-form select');
  await key.fill('different-region');
  await plan.selectOption('bailian');
  await expect(key).toHaveValue('');
  await key.fill('wrong-kind');
  await page.getByRole('button', {name:'保存并使用'}).click();
  await expect(page.locator('.provider-warning')).toContainText('sk-sp-');
  await key.fill('sk-sp-test-no-network');
  await page.getByLabel('配置名称').fill('离线测试');
  await page.getByRole('button', {name:'保存并使用'}).click();
  await expect(page.locator('.connection-progress')).toContainText('已切换模型');
  const planRow = page.locator('.saved-row').filter({hasText:'离线测试'});
  await expect(planRow.locator('.using')).toHaveText('使用中');
  await expect(page.locator('body')).not.toContainText('sk-sp-test-no-network');
  await page.getByTitle('移除 离线测试').click();
  await page.getByRole('button', { name:'确认移除', exact:true }).click();
  await expect(planRow).toHaveCount(0);
  const pass = page.locator('[data-icard-key="pass"]');
  const passLink = settings.getByRole('button', {name:'Biscuit 订阅', exact:true});
  const tiers = pass.locator('.pass-tier');
  const buy = name => tiers.filter({has:page.getByRole('heading', {name, exact:true})})
    .getByRole('button', {name:'立即订阅', exact:true});
  const disclosure = pass.getByText('已有网页端兑换码或换机导入？', {exact:true});
  const importToken = pass.getByLabel('订阅 Token', {exact:true});
  const selectPass = async ({ reveal = false } = {}) => {
    if (await settings.isVisible()) await settings.locator('.icard__close').click();
    await runPalette('/pass');
    await expect(pass).toBeVisible();
    if (!reveal) await expect(pass.locator('.icard__title')).toHaveText('Biscuit 订阅');
  };
  await passLink.click();
  await expect(pass).toBeVisible();
  await pass.locator('.icard__close').click();
  await expect(page.locator('#input')).toBeFocused();
  await selectPass();
  await expect(tiers.getByRole('heading')).toHaveText(['Starter', 'Pro', 'Max']);
  await expect(tiers.locator('.pass-tier__amount strong')).toHaveText(['$2.00', '$5.30', '$11.00']);
  await expect(tiers.locator('.pass-tier__price')).toHaveText(['$2.90 · 30 天', '$7.40 · 30 天', '$15.00 · 30 天']);
  await expect(pass.getByRole('button', {name:'立即订阅', exact:true})).toHaveCount(3);
  for (const [width, height] of [[1440, 920], [800, 560]]) {
    await resize(app, page, width, height);
    for (const theme of ['light', 'dark']) {
      await page.evaluate(value => setTheme(value), theme);
      await shot(theme + '-pass-tiers-' + width);
      const boxes = await tiers.evaluateAll(cards => {
        const sheet = document.querySelector('#sheet');
        return { contentWidth: sheet.scrollWidth, stageWidth: sheet.clientWidth,
          cards: cards.map(card => {
            const { left, right, top, bottom } = card.getBoundingClientRect();
            return { left, right, top, bottom };
          }) };
      });
      expect(boxes.contentWidth).toBeLessThanOrEqual(boxes.stageWidth + 1);
      const [starter, pro, max] = boxes.cards;
      expect(max.right).toBeLessThanOrEqual(width);
      expect([pro.top, max.top]).toEqual([starter.top, starter.top]);
      expect(pro.left).toBeGreaterThan(starter.right);
      expect(max.left).toBeGreaterThan(pro.right);
    }
  }
  await resize(app, page, 1440, 920);
  await page.evaluate(() => setTheme('light'));
  await page.keyboard.press('Escape');
  await expect(pass).toHaveCount(0);
  await expect(page.locator('#input')).toBeFocused();
  await selectPass();
  await expect(importToken).toBeHidden();
  await disclosure.click();
  await expect(importToken).toBeVisible();
  await shot('pass-import');
  await pass.getByLabel('网关地址').fill(fixture.url);
  await importToken.fill(gatewayToken);
  await pass.getByRole('button', {name:'读取模型与额度'}).click();
  const passReveal = page.locator('.pass-reveal--inline');
  await expect(passReveal).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(passReveal).toHaveCount(0);
  await expect(pass).toBeVisible();
  await expect(importToken).toBeHidden();
  await expect(importToken).toHaveValue('');
  const quota = pass.locator('.gateway-quota');
  await expect(quota).toContainText('$7.50');
  await expect(quota).toContainText('有效');
  await expect(pass.getByRole('group', {name:'订阅模型'}).getByRole('button')).toHaveCount(87);
  const gpt = pass.getByRole('button', {name:/^GPT fixture/});
  await expect(gpt).toHaveAttribute('aria-pressed', 'true');
  await shot('gateway-subscription');
  const searchModels = pass.getByRole('searchbox', {name:'搜索订阅模型'});
  await searchModels.fill('CLAUDE');
  await expect(gpt).toHaveCount(0);
  const claude = pass.getByRole('button', {name:/^Claude fixture/});
  await claude.click();
  await expect(claude).toHaveAttribute('aria-pressed', 'true');
  await pass.getByRole('button', {name:'刷新额度与模型'}).click();
  await expect(quota).toContainText('$7.50');
  await page.keyboard.press('Control+k');
  await expect(page.locator('#palette')).toBeVisible();
  await page.locator('#palette [role=option]').filter({ hasText: '/models' }).first().click();
  await expect(settings).toBeVisible();
  const gatewayRow = settings.locator('.saved-row').filter({hasText:'openai/gpt-fixture'});
  const claudeRow = settings.locator('.saved-row').filter({hasText:'anthropic/claude-fixture'});
  await expect(claudeRow.locator('.using')).toHaveText('使用中');
  const localRow = settings.locator('.saved-row').filter({hasText:'本地模型'});
  await localRow.getByRole('button', {name:'使用', exact:true}).click();
  await expect(localRow.locator('.using')).toHaveText('使用中');
  await gatewayRow.getByRole('button', {name:'使用', exact:true}).click();
  await expect(gatewayRow.locator('.using')).toHaveText('使用中');
  await shot('saved-models');
  await expect(page.locator('body')).not.toContainText(gatewayToken);
  const removeModel = async row => {
    await row.getByRole('button', {name:/移除/}).click();
    await row.getByRole('button', {name:'确认移除', exact:true}).click();
    await expect(row).toHaveCount(0);
  };
  await removeModel(claudeRow);
  await removeModel(gatewayRow);

  await app.evaluate(({ shell }) => {
    shell.openExternal = async url => { (globalThis.openedPaymentUrls ??= []).push(url); };
  });
  await selectPass();
  const waiting = text => pass.getByRole('status').filter({hasText:text});
  const pending = () => page.evaluate(key => JSON.parse(localStorage.getItem(key)), pendingKey);
  for (const [name, plan] of [['Starter', 'starter'], ['Pro', 'pro']]) {
    await buy(name).click();
    await expect(waiting('等待付款确认…')).toBeVisible();
    expect((await pending()).plan_key).toBe(plan);
    await pass.getByRole('button', {name:'取消', exact:true}).click();
    await expect(buy(name)).toBeEnabled();
    expect(await pending()).toBeNull();
  }

  await buy('Max').click();
  await expect(waiting('等待付款确认…')).toBeVisible();
  const beforeClose = await pending();
  expect(beforeClose).toEqual({base_url:fixture.url, order_id:orderId, claim_secret:claimSecret,
    plan_key:'max', provider:'afdian', checkout_url:checkoutUrl, expires_at:expect.any(String)});
  await pass.getByRole('button', {name:'打开付款页面'}).click();
  await expect.poll(() => app.evaluate(() => globalThis.openedPaymentUrls)).toEqual(Array(4).fill(checkoutUrl));
  await shot('pass-checkout-pending');

  await page.keyboard.press('Escape');
  await expect(pass).toBeHidden();
  await expect(page.locator('#input')).toBeFocused();
  expect(await pending()).toEqual(beforeClose);
  await page.keyboard.press('Control+k');
  await expect(page.locator('#palette')).toBeVisible();
  await page.locator('#palette [role=option]').filter({ hasText: '/models' }).first().click();
  await expect(settings).toBeVisible();
  await passLink.click();
  await expect(waiting('等待付款确认…')).toBeVisible();

  const releaseClaim = paidClaim();
  const beforeResume = claimCount;
  await page.reload();
  await expect(page.locator('#startup')).toHaveCount(0, {timeout:15000});
  await selectPass();
  expect(await pending()).toEqual(beforeClose);
  await expect(waiting('正在确认上次付款订单…')).toBeVisible();
  await expect.poll(() => claimCount).toBeGreaterThan(beforeResume);
  releaseClaim();
  await expect(waiting('付款已确认，正在启用模型…')).toBeVisible();
  expect(await pending()).toEqual(beforeClose);
  const receipt = path.join(config, 'pass-claims', orderId + '.json');
  if (process.platform !== 'win32') expect((await fs.stat(receipt)).mode & 0o777).toBe(0o600);
  expect(JSON.parse(await fs.readFile(receipt, 'utf8')).token).toBe(checkoutToken);
  const claimsAfterPayment = claimCount;

  // Finish the privately saved claim while the user is back in chat.
  await page.keyboard.press('Escape');
  checkoutCatalogReady = true;
  await expect.poll(pending, {timeout:12000}).toBeNull();
  await expect(page.locator('#model')).toContainText('openai/gpt-fixture');
  await expect(passReveal).toHaveCount(0);
  await selectPass({ reveal:true });
  await expect(passReveal).toBeVisible();
  expect(claimCount).toBe(claimsAfterPayment);
  expect(orders).toEqual(['starter', 'pro', 'max']);
  await expect(fs.stat(receipt)).rejects.toMatchObject({code:'ENOENT'});
  const modelFile = path.join(config, 'models.json');
  if (process.platform !== 'win32') expect((await fs.stat(modelFile)).mode & 0o777).toBe(0o600);
  const savedPass = Object.values(JSON.parse(await fs.readFile(modelFile, 'utf8')))
    .find(row => row.plan === 'biscuit-gateway');
  expect(savedPass).toMatchObject({key:checkoutToken, model:'openai/gpt-fixture'});
  const storage = await page.evaluate(() => JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage)]));
  expect(storage).not.toMatch(/claim_secret|biscuit_[a-f0-9]{64}/i);
  const passCard = passReveal.getByRole('button', {name:/Biscuit Pass.*Max.*11.00/i});
  await expect(passCard).toBeFocused();
  await expect(passCard).toContainText('$15.00 · 30d');
  await expect(passCard.locator('.pass-card__turn')).not.toHaveClass(/is-entering/);
  await shot('biscuit-pass-reveal');
  await passCard.click();
  await expect(passCard).toHaveAttribute('aria-pressed', 'true');
  await passCard.press('Enter');
  await expect(passCard).toHaveAttribute('aria-pressed', 'false');
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable:true, value:{ async writeText(value) {
      window.biscuitCopiedPass = value;
    } } });
  });
  await passReveal.getByRole('button', {name:'复制备份兑换码'}).click();
  await expect(passReveal.getByRole('button', {name:'已复制'})).toBeVisible();
  expect(await page.evaluate(() => window.biscuitCopiedPass)).toBe(checkoutToken);
  await expect(page.locator('body')).not.toContainText(checkoutToken);
  await passReveal.getByRole('button', {name:'开始使用'}).click();
  await expect(passReveal).toHaveCount(0);
  await expect(pass).toHaveCount(0);
  await expect(page.locator('#input')).toBeFocused();
  await selectPass();
  await expect(quota).toContainText('$11.00');
  await searchModels.fill('claude');
  await claude.click();
  await expect(claude).toHaveAttribute('aria-pressed', 'true');
  await page.reload();
  await expect(page.locator('#startup')).toHaveCount(0, {timeout:15000});
  await selectPass();
  await expect(quota).toContainText('$11.00');
  await expect(claude).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Control+k');
  await expect(page.locator('#palette')).toBeVisible();
  await page.locator('#palette [role=option]').filter({ hasText: '/models' }).first().click();
  await expect(settings).toBeVisible();
  await removeModel(gatewayRow);
  await removeModel(claudeRow);
  await page.getByRole('button', {name:'编辑模型 本地模型'}).click();
  await expect(page.getByLabel('API key', {exact:true})).toBeVisible();
  await shot('custom-api-settings');
  await page.getByRole('button', {name:'取消', exact:true}).click();
  await source('自定义 API').click();
  await expect(page.getByLabel('API key', {exact:true})).toBeVisible();
  await page.getByLabel('API key', {exact:true}).press('Escape');
  await expect(page.locator('#input')).toBeFocused();
  await page.locator('#model').click();
  await expect(page.locator('#model-options')).toContainText('本地模型');
  await page.getByRole('button', {name:'管理模型…'}).click();
  await expect(passLink).toBeVisible();
  await expect(settings.getByLabel('网关地址')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.locator('#model')).toHaveText('连接模型');
  const stored = JSON.parse(await fs.readFile(path.join(config,'models.json'), 'utf8'));
  expect(Object.keys(stored)).toEqual(['本地模型']);
  await checkTask({page, tmp, shot, fixture});
  expect(errors).toEqual([]);
  console.log('PASS project geometry, search, import/definition targets, mentions, terminal lifecycle, plan validation, standalone Pass, resumable checkout and saved models');
} catch (err) {
  if (page && !page.isClosed()) {
    console.error((await page.locator('body').innerText()).slice(0,900));
    await shot('check-failure').catch(() => {});
  }
  throw err;
} finally {
  await app?.close();
  await fixture.close();
  await fs.rm(tmp, { recursive: true, force: true });
}

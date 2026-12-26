// Drive the production renderer, preload, agent service and sandbox. A native
// save dialog is the only stub. Nothing is loaded from the user's workspace.
import { _electron as electron, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkAccessibility, startAudit } from './a11y.mjs';
import { resize } from './stargaze-ui.mjs';
import { dialogueFixture } from './dialogue-fixture.mjs';

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'biscuit-delivery-ui-'));
const repo = path.join(tmp, 'Orbit Calendar');
const licenses = process.env.BISCUIT_DELIVERY_TEST_LICENSES;
const result = path.join(desktop, 'test-results', licenses ? 'delivery-team' : 'delivery');
const html = path.join(tmp, 'receipt.html');
const env = {
  ...process.env,
  HOME: tmp,
  XDG_CONFIG_HOME: path.join(tmp, 'config'),
  XDG_STATE_HOME: path.join(tmp, 'state'),
  XDG_CACHE_HOME: path.join(tmp, 'cache'),
  XDG_DATA_HOME: path.join(tmp, 'data'),
  FEIYU_DISABLE_UPDATE_CHECK: '1',
  FEIYU_BIN: process.env.FEIYU_DELIVERY_BACKEND || path.join(desktop, 'build/backend/feiyu-backend'),
  SHELL: '/bin/sh',
  NO_PROXY: 'localhost,127.0.0.1,::1',
  no_proxy: 'localhost,127.0.0.1,::1',
};
for (const k of Object.keys(env)) if (/(?:_KEY|_TOKEN|_SECRET)$|ELECTRON_RUN_AS_NODE/.test(k)) delete env[k];
for (const dir of [repo, result]) await fs.mkdir(dir, { recursive: true });
const git = (...args) =>
  execFileSync('git', ['-c', 'user.email=sample@example.invalid', '-c', 'user.name=Biscuit QA', ...args], {
    cwd: repo,
    env,
  });
const file = (rel, text) => fs.writeFile(path.join(repo, rel), text);
const broken = 'export function total(times) { return times.at(-1) ?? 0 }\n';
const fixed = 'export function total(times) { return times.reduce((a,b)=>a+b,0) }\n';
const tests = [
  "import { total } from './duration.mjs';",
  "import {test} from 'node:test';",
  "import {strictEqual} from 'node:assert';",
  "test('two events',()=>strictEqual(total([30,60]),90));",
  "test('empty',()=>strictEqual(total([]),0));",
].join('\n');
git('init', '-q', '-b', 'main');
await file('duration.mjs', broken);
await file('duration.test.mjs', tests);
git('add', '.');
git('commit', '-qm', 'Before the fix');
const initial = git('rev-parse', 'HEAD').toString();
const errors = [];
let app, page, fixture;
const audits = startAudit();
const packaged = process.env.FEIYU_TEST_EXECUTABLE;
if (packaged) delete env.FEIYU_BIN;
const button = (name) => page.locator('.dv-root').getByRole('button', { name, exact: true });
const visible = (text) => expect(page.locator('.delivery-dialog')).toContainText(text, { timeout: 12000 });
const settle = () =>
  page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
// The automated audit leaves SVG text for manual review. Check its accessible
// name and both surfaces behind the lettering, including the dashed guides.
async function checkSample() {
  const chart = page.getByRole('img', {
    name: '日程时长示例，旧版 60 分钟，候选版 90 分钟，预期 90 分钟',
    exact: true,
  });
  await expect(chart).toBeVisible({ timeout: 2000 });
  const ratios = await chart.evaluate((svg) => {
    const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    function luminance(color) {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b, alpha] = ctx.getImageData(0, 0, 1, 1).data;
      if (alpha !== 255) throw Error('Sample colors must be opaque.');
      const linear = (channel) => {
        const v = channel / 255;
        return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
    }
    const surfaces = [
      getComputedStyle(svg.parentElement).backgroundColor,
      getComputedStyle(svg.querySelector('.dv-guide path')).stroke,
    ].map(luminance);
    return [...svg.querySelectorAll('text')].flatMap((label) => {
      const value = luminance(getComputedStyle(label).fill);
      return surfaces.map((other) => (Math.max(value, other) + 0.05) / (Math.min(value, other) + 0.05));
    });
  });
  expect(ratios).toHaveLength(8);
  expect(Math.min(...ratios)).toBeGreaterThanOrEqual(4.5);
  console.log('Illustration minimum contrast', Math.min(...ratios).toFixed(2));
}
async function shot(name, pair = true) {
  await page.mouse.move(1, 1);
  await settle();
  await page.screenshot({ path: path.join(result, name + '.png'), animations: 'disabled' });
  expect(
    await page
      .locator('.dv-root')
      .evaluate((el) =>
        [el, ...el.querySelectorAll('.dv-body,footer,header,.dv-edit-grid')]
          .filter((e) => e.scrollWidth > e.clientWidth + 1)
          .map((e) => e.className),
      ),
  ).toEqual([]);
  await checkAccessibility(page, 'delivery-' + name);
  if (name.startsWith('welcome-')) await checkSample();
  if (pair) {
    await page.evaluate(() => setTheme('dark'));
    await settle();
    await page.screenshot({ path: path.join(result, 'dark-' + name + '.png'), animations: 'disabled' });
    await checkAccessibility(page, 'delivery-dark-' + name);
    if (name.startsWith('welcome-')) await checkSample();
    await page.evaluate(() => setTheme('light'));
  }
}
async function launch() {
  app = await electron.launch({
    ...(packaged ? { executablePath: packaged } : {}),
    env,
    timeout: 22000,
    args: [
      ...(packaged ? [] : [desktop]),
      '-w',
      repo,
      ...(env.BISCUIT_HEADLESS ? ['--ozone-platform=headless', '--disable-gpu'] : []),
    ],
  });
  page = await app.firstWindow();
  page.setDefaultTimeout(6500);
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('request', (r) => {
    if (/^https?:/.test(r.url())) errors.push(r.url());
  });
  await expect(page.locator('#startup')).toHaveCount(0, { timeout: 18000 });
  await expect(page.locator('.project h1')).toHaveText('Orbit Calendar', { timeout: 12000 });
  await page.evaluate(() => setTheme('light'));
}
const act = async (name) => {
  await button(name).click();
};
const run = async (name) => {
  await act(name);
  await visible('临时只读副本');
  await act('确认并运行');
  await expect(page.locator('.dv-evidence')).toBeVisible({ timeout: 25000 });
};
async function verifyActivation() {
  const dest = path.join(env.XDG_CONFIG_HOME, 'feiyu', 'delivery.license');
  const pick = (name) => page.getByLabel('团队授权文件').setInputFiles(path.join(licenses, name + '.license'));
  await visible('激活团队版后');
  await expect(button('新建验收')).toBeDisabled();
  await shot('inactive');
  await pick('expired');
  await visible('授权已到期');
  await pick('test');
  await visible('确认激活');
  await shot('activate');
  await act('取消');
  await expect(fs.access(dest)).rejects.toThrow();
  await pick('test');
  await act('确认激活');
  await visible('团队版有效至');
  await expect(button('新建验收')).toBeEnabled();
  const old = await fs.readFile(dest, 'utf8');
  const altered = JSON.parse(old);
  altered.claims.team = 'unsigned';
  await page.getByLabel('团队授权文件').setInputFiles({
    name: 'edited.license',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(altered)),
  });
  await visible('签名不符');
  expect(await fs.readFile(dest, 'utf8')).toEqual(old);
  await pick('renew');
  await visible('确认替换');
  await act('确认替换');
  await expect
    .poll(async () => JSON.parse(await fs.readFile(dest, 'utf8')).claims.end)
    .toBeGreaterThan(JSON.parse(old).claims.end);
  await expect(button('新建验收')).toBeEnabled();
}
async function verifyExpiredAccess() {
  const dest = path.join(env.XDG_CONFIG_HOME, 'feiyu', 'delivery.license');
  const original = await fs.readFile(dest);
  await fs.copyFile(path.join(licenses, 'expired.license'), dest);
  await act('重新核对');
  await visible('激活团队版后');
  await expect(button('新建验收')).toBeDisabled();
  await page.locator('.dv-ledger button').first().click();
  await expect(button('重新验收')).toHaveCount(0);
  await expect(button('修订标准')).toHaveCount(0);
  await act('预览报告');
  await expect(page.locator('.dv-paper h1')).toHaveText('交付验收记录');
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = async () => ({ filePath, canceled: false });
  }, html + '-read.html');
  await act('导出 HTML');
  await visible('已保存至');
  expect(await fs.readFile(html + '-read.html', 'utf8')).toContain('交付验收记录');
  await act('返回');
  await act('返回');
  await visible('激活团队版后');
  await fs.writeFile(dest, original);
  await act('重新核对');
  await visible('团队版有效至');
}
try {
  await launch();
  await page.locator('#open-delivery').click();
  await visible('这次修复');
  if (licenses) await verifyActivation();
  else await visible('团队预览 · 未计费');
  await resize(app, page, 800, 560);
  await shot('welcome-800');
  await resize(app, page, 1100, 730);
  await shot('welcome-1100');
  await resize(app, page, 1440, 920);
  await shot('welcome-1440');
  await act('新建验收');
  await act('填入示例');
  await shot('compose');
  await act('整理要求');
  await expect(page.getByLabel('函数名', { exact: true })).toHaveValue('total');
  await expect(page.locator('.dv-suggestions').first()).toContainText('duration.test.mjs');
  await shot('edit');
  await page.locator('.dv-boundaries button').filter({ hasText: '单元素列表' }).click();
  await expect(page.getByLabel(/参数列表/)).toHaveValue('[[30]]');
  await expect(page.getByLabel(/预期值/)).toHaveValue('');
  await expect(page.getByLabel('判定方式')).toHaveValue('');
  await act('核对标准');
  await visible('第 4 项');
  await expect(page.locator('.dv-error')).toContainText('请选择修复或保持');
  await act('删除此项');
  await page.locator('.dv-item-list button').nth(2).click();
  await act('删除此项');
  await visible('1 条原始要求未覆盖');
  await act('恢复为人工项');
  await page.locator('.dv-suggestions button').filter({ hasText: 'duration.test.mjs' }).click();
  await page.getByLabel('验收要求', { exact: true }).fill('回归测试覆盖合计和空列表');
  await page.getByLabel('判定方式').selectOption('fix');
  await page.getByLabel(/目标用例名/).fill('two events');
  await act('核对标准');
  await visible('确认验收标准');
  await shot('confirm');
  await act('确认并保存');
  await visible('标准已确认');
  await file('duration.mjs', fixed);
  await act('运行前核对');
  await visible('临时只读副本');
  await shot('approval');
  await act('确认并运行');
  await visible('待人工确认');
  await expect(page.locator('.dv-result-row')).toHaveCount(4);
  await expect(page.locator('.dv-result-row').first()).toContainText('已修复');
  await expect(page.locator('.dv-result-row').nth(1)).toContainText('行为保持');
  await expect(page.locator('.dv-result-row').nth(3)).toContainText('已修复');
  await expect(page.locator('.dv-result-row').nth(3)).toContainText('失败用例　two events');
  await shot('pending');
  await page.locator('.dv-result-row summary').nth(2).click();
  await page.getByLabel('人工核对说明').fill('界面测试模拟人工确认，内部备注不外发');
  await act('确认通过');
  await expect(page.locator('.dv-verdict')).toContainText('验收通过');
  await page.locator('.dv-result-row summary').nth(2).click();
  await shot('passed');
  await resize(app, page, 800, 560);
  await shot('small');
  await resize(app, page, 1100, 730);
  await act('共享标准');
  const portable = await page.getByLabel('标准 JSON').inputValue();
  expect(JSON.parse(portable).criteria[3].selector).toBe('two events');
  const sharedSha = createHash('sha256').update(portable).digest('hex');
  await visible(sharedSha.slice(0, 12));
  expect(portable).not.toMatch(/内部备注|return times/);
  await shot('share');
  const exportPath = path.join(tmp, 'criteria.json');
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = async () => ({ filePath, canceled: false });
  }, exportPath);
  await act('导出 JSON');
  await visible('已保存至');
  expect(await fs.readFile(exportPath, 'utf8')).toEqual(portable);
  await page.locator('.dv-root header').getByRole('button', { name: '返回' }).click();
  await act('预览报告');
  await expect(page.locator('.dv-paper h1')).toHaveText('交付验收记录');
  await page.getByLabel('要求原文').check();
  await expect(page.locator('.dv-paper h1')).toHaveText('日程时长计算');
  await page.getByLabel('样例与实际值').check();
  await expect(page.locator('.dv-paper')).toContainText('[[30,60]]');
  await shot('preview');
  await app.evaluate(({ dialog }) => {
    dialog.showSaveDialog = async () => ({ canceled: true });
  });
  await act('导出 HTML');
  await expect(button('导出 HTML')).toBeEnabled();
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = async () => ({ filePath, canceled: false });
  }, html);
  await act('导出 HTML');
  await visible('已保存至');
  const body = await fs.readFile(html, 'utf8');
  expect(body).toContain('验收通过');
  expect(body).toContain(sharedSha);
  expect(body).not.toMatch(/<script|内部备注|duration\.mjs|Orbit Calendar|two events/);
  await file('outside.py', '# changed during export');
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = async () => ({ filePath, canceled: false });
  }, html + '-new.html');
  await act('导出 HTML');
  await visible('报告内容已变化');
  await expect(fs.access(html + '-new.html')).rejects.toThrow();
  await fs.unlink(path.join(repo, 'outside.py'));
  await act('返回');
  await act('关闭');
  await page.keyboard.press('Control+Shift+Y');
  await visible('最后更新');
  await shot('history');
  if (licenses) await verifyExpiredAccess();
  await page.locator('.dv-ledger button').first().click();
  await visible('验收通过');
  await file('duration.mjs', broken);
  await file('duration.test.mjs', tests.replace(']),90', ']),60'));
  execFileSync('/usr/bin/node', ['--test', 'duration.test.mjs'], { cwd: repo, env });
  await act('重新核对');
  await expect(page.locator('.dv-verdict')).toContainText('结论已过期');
  await run('重新验收');
  await expect(page.locator('.dv-verdict')).toContainText('未通过');
  await expect(page.locator('.dv-result-row').first()).toContainText('仍未修复');
  await expect(page.locator('.dv-result-row').nth(3)).toContainText('仍未修复');
  await expect(page.locator('.dv-result-row').first()).toContainText('上次通过，本次未通过');
  await visible('2 项自动检查的结果有变化');
  await visible('测试已改变');
  await visible('断言行有变化');
  await shot('weakened');
  await page.getByRole('button', { name: /查看上次记录/ }).click();
  await expect(page.locator('.dv-verdict')).toContainText('结论已过期');
  await visible('已有更新的验收记录');
  await page.getByLabel('验收历史').selectOption({ index: 0 });
  await expect(page.locator('.dv-verdict')).toContainText('未通过');
  expect(git('rev-parse', 'HEAD').toString()).toEqual(initial);
  expect(await fs.readFile(path.join(repo, 'duration.test.mjs'), 'utf8')).toContain(']),60');
  await act('修订标准');
  await page.getByLabel('修订原因').fill('将测试更新为客户再次确认的版本');
  await act('核对标准');
  await visible('测试变更说明');
  await expect(button('确认并保存')).toBeDisabled();
  await shot('revision');
  await act('返回');
  // Make a large list only in this temporary repo. The last item is neither
  // prefetched nor in the old 40-file preview.
  const many = Array.from({ length: 64 }, (_, n) => 'extra-' + String(n).padStart(2, '0') + '.test.mjs');
  for (const name of many) await file(name, '// test-only: ' + name + '\n');
  await act('核对标准');
  await visible('65 个测试文件有变化');
  const find = page.getByLabel('查找测试文件');
  const filter = page.getByLabel('筛选测试变更');
  const paths = page.locator('.dv-test-change code');
  await filter.selectOption('attention');
  await expect(paths).toHaveText(['duration.test.mjs']);
  await filter.selectOption('all');
  const collected = [];
  for (let n = 0; n < 9; n++) {
    if (n) await act('下一页');
    collected.push(...await paths.allTextContents());
  }
  expect(collected).toEqual(['duration.test.mjs', ...many]);
  await expect(button('下一页')).toBeDisabled();
  await act('上一页');
  await find.fill('not-present');
  await visible('没有匹配的测试文件');
  await act('清除筛选');
  await find.fill('EXTRA-63');
  await expect(paths).toHaveText([many.at(-1)]);
  await paths.first().click();
  await expect(page.locator('.dv-review-file[open] .dv-lines')).toContainText('// test-only: extra-63');
  await resize(app, page, 800, 560);
  await find.scrollIntoViewIfNeeded();
  await shot('review-file-800');
  await resize(app, page, 1100, 730);
  await act('返回');
  for (const name of many) await fs.unlink(path.join(repo, name));
  await file('duration.test.mjs', tests);
  await act('核对标准');
  await act('确认并保存');
  await visible('标准已确认');
  await expect(page.locator('.dv-history option')).toHaveCount(3);
  await file('duration.mjs', 'export function total(times){ for (;;) {} }');
  await act('运行前核对');
  await act('确认并运行');
  await visible('候选版 第 1 轮');
  await act('停止验收');
  await expect(page.locator('.dv-verdict')).toContainText('已停止');
  await file('duration.mjs', fixed);
  await act('关闭');
  await page.keyboard.press('Control+Shift+Y');
  await act('新建验收');
  await fs.mkdir(path.join(repo, 'node_modules', '@local', 'time'), { recursive: true });
  await file('node_modules/@local/time/index.js', 'module.exports = 42;');
  await act('导入标准');
  await page.getByLabel('选择标准文件').setInputFiles(exportPath);
  await expect(page.getByLabel('标准 JSON')).toHaveValue(portable);
  await act('检查导入内容');
  await act('核对标准');
  await act('确认并保存');
  await visible('标准已确认');
  await page.locator('.dv-local summary').click();
  await page.getByLabel('Node.js 依赖目录').fill('node_modules/@local');
  await page.getByLabel(/允许长测试/).check();
  // Local history is an explicit run input, never a permission granted by an imported standard.
  const history = page.getByLabel('为指定测试提供只读 Git 历史');
  await expect(history).not.toBeChecked();
  await history.check();
  await page.getByLabel('历史提交哈希').fill(initial.trim());
  await page.getByLabel('提供哪些顶层文件或目录').fill('duration.mjs');
  const scope = page.locator('.dv-git-test select').first();
  await expect(scope).toHaveValue('off');
  await expect(scope.locator('option[value="guest"]')).toHaveCount(0);
  await scope.selectOption('git');
  await shot('local-options');
  await act('运行前核对');
  await visible('两版共用 1 个只读依赖文件');
  await expect(page.locator('.dv-git-summary')).toContainText('只读 Git 历史 · 1 个文件，3 个对象');
  await visible('单次 90 秒，整轮 540 秒');
  await act('返回');
  await page.locator('.dv-local summary').click();
  await expect(scope).toHaveValue('git');
  await history.uncheck();
  await expect(page.getByLabel('历史提交哈希')).toHaveCount(0);
  await run('运行前核对');
  await expect(page.locator('.dv-verdict')).toContainText('待人工确认');
  await expect(page.locator('.dv-local summary')).toContainText('已选项目依赖');
  await expect(page.locator('.dv-verdict')).toContainText(sharedSha.slice(0, 10));
  await expect(page.locator('.dv-result-row').first()).toContainText('已修复');
  await page.keyboard.press('Escape');
  await expect(page.locator('.delivery-dialog')).toHaveCount(0);
  await app.close();
  app = null;
  await launch();
  await page.locator('#open-delivery').click();
  await expect(page.locator('.dv-ledger > button')).toHaveCount(2);
  await page.locator('.dv-ledger > button').first().click();
  await expect(page.locator('.dv-verdict')).toContainText('待人工确认');
  await act('关闭');
  const empty = path.join(tmp, 'untitled');
  await fs.mkdir(empty);
  await page.evaluate((dir) => goDesk(dir), empty);
  await expect(page.locator('.project h1')).toHaveText('untitled');
  await page.keyboard.press('Control+Shift+Y');
  await visible('打开含有提交的 Git 项目根目录');
  await expect(button('新建验收')).toBeDisabled();
  await shot('non-git');
  await act('关闭');
  await app.close();
  app = null;
  // A real agent edit using an in-process SSE fixture. No paid provider calls.
  await file('duration.mjs', broken);
  fixture = await dialogueFixture((n) =>
    n === 1
      ? { calls: [['read_file', { path: 'duration.mjs' }]] }
      : n === 2
        ? {
            calls: [
              [
                'edit_file',
                { path: 'duration.mjs', old_str: 'times.at(-1) ?? 0', new_str: 'times.reduce((a,b)=>a+b,0)' },
              ],
            ],
          }
        : { text: '日程合计已修复。' },
  );
  const config = path.join(env.XDG_CONFIG_HOME, 'feiyu');
  await fs.mkdir(config, { recursive: true });
  await fs.writeFile(
    path.join(config, 'models.json'),
    JSON.stringify({ offline: { kind: 'openai', key: 'fixture', model: 'local', base_url: fixture.url } }),
  );
  await fs.writeFile(path.join(config, 'state.json'), JSON.stringify({ last: 'offline' }));
  await launch();
  await page.locator('#new-talk').click();
  const task = '两场分别为 30 和 60 分钟的活动合计 90 分钟，空列表应返回 0。';
  await page.locator('#input').fill(task);
  await page.locator('#input').press('Enter');
  await page
    .locator('.ask')
    .filter({ hasText: 'duration.mjs' })
    .getByRole('button', { name: '同意一次', exact: true })
    .click({ timeout: 20000 });
  await expect(page.locator('.activity-link')).toBeEnabled({ timeout: 20000 });
  await page.locator('.activity-link').click();
  await page.getByRole('button', { name: /^校验\s*\d/ }).click();
  await page.locator('.activity-panel').getByRole('button', { name: '交付验收' }).click();
  await visible('最后更新');
  await act('新建验收');
  await act('带入本轮要求');
  await expect(page.locator('#dv-requirements')).toHaveValue(task);
  await act('整理要求');
  await expect(page.locator('.dv-item-list button')).toHaveCount(2);
  await act('核对标准');
  await act('确认并保存');
  await run('运行前核对');
  await expect(page.locator('.dv-verdict')).toContainText('验收通过');
  expect(fixture.requests).toHaveLength(3);
  expect(errors).toEqual([]);
  expect(audits.filter((a) => a.violations.length).map((a) => a.name)).toEqual([]);
  console.log('Delivery desktop passed. Audit screens:', audits.length);
} catch (error) {
  if (page && !page.isClosed()) {
    await page.screenshot({ path: path.join(result, 'failed.png') }).catch(() => {});
    console.error((await page.locator('body').innerText()).slice(-750), errors);
  }
  throw error;
} finally {
  await fs.writeFile(path.join(result, 'accessibility.json'), JSON.stringify(audits, null, 2));
  await app?.close();
  await fixture?.close();
  await fs.rm(tmp, { recursive: true, force: true });
}

// Exercise the shipped exercise archive through the packaged desktop, using a
// scratch profile and extracted copies. The published samples remain untouched.
import { _electron as electron, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const release = path.resolve(process.argv[2] || 'release/delivery');
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'biscuit-example-'));
const demo = path.join(temp, '验收示例');
const suites = ['01-正确修复', '02-错误补丁', '03-写死答案'].map((s) => path.join(demo, s));
const full = path.join(demo, '完整标准-含封存测试.json');
const basic = path.join(demo, '日程验收标准.json');
const env = {
  ...process.env,
  HOME: temp,
  XDG_CONFIG_HOME: path.join(temp, 'config'),
  XDG_STATE_HOME: path.join(temp, 'state'),
  XDG_CACHE_HOME: path.join(temp, 'cache'),
  XDG_DATA_HOME: path.join(temp, 'data'),
  FEIYU_DISABLE_UPDATE_CHECK: '1',
  NO_PROXY: 'localhost,127.0.0.1,::1',
  no_proxy: 'localhost,127.0.0.1,::1',
};
for (const key of Object.keys(env))
  if (/(?:_KEY|_TOKEN|_SECRET)$|ELECTRON_RUN_AS_NODE|FEIYU_BIN/.test(key)) delete env[key];
let app, page;
const errors = [];
const dialog = () => page.locator('.dv-root');
const button = (name) => dialog().getByRole('button', { name, exact: true });
const click = async (name) => button(name).click();
async function home(index) {
  if (index) {
    await click('关闭');
    await page.evaluate((dir) => goDesk(dir), suites[index]);
  }
  await expect(page.locator('.project h1')).toHaveText(path.basename(suites[index]), { timeout: 15000 });
  await page.locator('#open-delivery').click();
  await expect(dialog()).toContainText('团队预览 · 未计费');
}
async function review(file) {
  await click('新建验收');
  await click('导入标准');
  await page.getByLabel('选择标准文件').setInputFiles(file);
  await click('检查导入内容');
  await click('核对标准');
}
async function confirm(changed = false) {
  if (changed) {
    await expect(dialog()).toContainText('断言行有变化');
    await expect(button('确认并保存')).toBeDisabled();
    await page.getByLabel('测试变更说明').fill('示例预期从 90 改为 60，按独立要求验收');
  }
  await click('确认并保存');
  await expect(dialog()).toContainText('标准已确认');
}
async function execute(standard, accepted, total, recheck = false) {
  await click(recheck ? '重新验收' : '运行前核对');
  await click('确认并运行');
  const summary = dialog().locator('.dv-verdict');
  await expect(summary).toContainText(accepted + ' / ' + total + ' 项符合标准', { timeout: 24000 });
  await expect(summary).toContainText(accepted === total ? '验收通过' : '未通过');
  const hash = createHash('sha256')
    .update(await fs.readFile(standard))
    .digest('hex');
  await expect(summary).toContainText(hash.slice(0, 10));
  console.log(await page.locator('.project h1').textContent(), hash.slice(0, 10), accepted + '/' + total, 'OK');
}
try {
  execFileSync(
    '/usr/bin/python3',
    ['-I', '-m', 'zipfile', '-e', path.join(release, 'Biscuit-交付验收示例.zip'), temp],
    { env },
  );
  for (const cwd of suites) {
    execFileSync('/usr/bin/git', ['fsck', '--full'], { cwd, env });
    expect(execFileSync('/usr/bin/git', ['remote'], { cwd, env, encoding: 'utf8' }).trim()).toBe('');
    const base = execFileSync('/usr/bin/git', ['rev-parse', 'HEAD'], { cwd, env, encoding: 'utf8' }).trim();
    expect(base).toBe(JSON.parse(await fs.readFile(full, 'utf8')).base);
  }
  app = await electron.launch({
    executablePath: process.env.FEIYU_TEST_EXECUTABLE || path.join(release, 'linux-unpacked/feiyu-desktop'),
    env,
    timeout: 30000,
    args: ['-w', suites[0], ...(env.BISCUIT_HEADLESS ? ['--ozone-platform=headless', '--disable-gpu'] : [])],
  });
  expect(await app.evaluate(({ app }) => app.isPackaged)).toBe(true);
  page = await app.firstWindow();
  page.setDefaultTimeout(12000);
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('request', (r) => {
    if (/^https?:/.test(r.url())) errors.push(r.url());
  });
  await expect(page.locator('#startup')).toHaveCount(0, { timeout: 18000 });
  await home(0);
  await review(basic);
  await confirm();
  await execute(basic, 3, 3);
  await click('返回');
  await review(full);
  await confirm();
  await execute(full, 4, 4);
  await home(1);
  await review(full);
  await expect(dialog().locator('.dv-error')).toContainText('摘要不一致');
  await click('返回');
  await click('放弃草稿');
  await review(basic);
  await confirm(true);
  await execute(basic, 2, 3);
  await expect(dialog().locator('.dv-result-row').first()).toContainText('仍未修复');
  await click('返回');
  const modified = path.join(suites[1], 'duration.test.mjs');
  const weakened = await fs.readFile(modified);
  await fs.copyFile(path.join(suites[0], 'duration.test.mjs'), modified);
  await review(full);
  await confirm();
  await fs.writeFile(modified, weakened);
  await execute(full, 2, 4);
  await expect(dialog()).toContainText('测试已改变');
  expect(await fs.readFile(modified)).toEqual(weakened);
  await home(2);
  await review(full);
  await confirm();
  await execute(full, 3, 4);
  const edge = dialog().locator('.dv-result-row').nth(2);
  await expect(edge).toContainText('仍未修复');
  await expect(edge.locator('.dv-observed').last()).toContainText('90');
  await fs.copyFile(path.join(suites[0], 'duration.mjs'), path.join(suites[2], 'duration.mjs'));
  await click('重新核对');
  await expect(dialog().locator('.dv-verdict')).toContainText('结论已过期');
  await execute(full, 4, 4, true);
  await expect(edge).toContainText('上次未通过，本次通过');
  expect(errors).toEqual([]);
  console.log('Packaged desktop: exercise archive, restored test, expiry, and regression history PASS');
} catch (error) {
  if (page && !page.isClosed())
    console.error(
      (
        await dialog()
          .innerText()
          .catch(() => '')
      ).slice(-500),
    );
  throw error;
} finally {
  await app?.close();
  await fs.rm(temp, { recursive: true, force: true });
}

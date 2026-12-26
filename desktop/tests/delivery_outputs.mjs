// Run on the actual output directory. No server, connections or user browser.
import { chromium, expect } from '@playwright/test';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const out = path.resolve(process.argv[2] || 'release/delivery');
const example = path.join(out, '验收示例');
const preview = path.join(out, 'Biscuit-交付验收预览.html');
const results = path.resolve('test-results/delivery-outputs');
await mkdir(results, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.BISCUIT_TEST_CHROMIUM || undefined });
const problems = [];
async function visit(file, width) {
  const page = await browser.newPage({ viewport: { width, height: 910 }, offline: true });
  page.on('request', (request) => {
    if (!request.url().startsWith('file:') && !request.url().startsWith('data:')) problems.push('Network request');
  });
  page.on('pageerror', (err) => problems.push(err.message));
  page.on('console', (m) => {
    if (m.type() === 'error') problems.push(m.text().slice(0, 160));
  });
  await page.goto(pathToFileURL(file).href);
  await page.evaluate(() => document.fonts.ready);
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth))
    .toBeLessThanOrEqual(1);
  return page;
}
try {
  const sha = createHash('sha256')
    .update(await readFile(path.join(example, '完整标准-含封存测试.json')))
    .digest('hex');
  for (const [name, total, verdict] of [
    ['01-修复通过', 4, '验收通过'],
    ['02-仍未修复', 2, '未通过'],
    ['03-写死答案', 3, '未通过'],
  ]) {
    for (const width of [375, 600, 980]) {
      const page = await visit(path.join(example, name + '.html'), width);
      await expect(page.locator('script,iframe,form,object,a,img')).toHaveCount(0);
      await expect(page.locator('.status')).toHaveText(verdict);
      await expect(page.locator('body')).toContainText(total + ' 项符合标准');
      await expect(page.locator('dl')).toContainText(sha);
      await expect(page.locator('tbody tr')).toHaveCount(4);
      if (name.startsWith('02')) await expect(page.locator('p.note')).toContainText('测试文件发生变化');
      if (name.startsWith('03')) await expect(page.locator('tbody tr').nth(2)).toContainText('仍未修复');
      if (width !== 600)
        await page.screenshot({ path: path.join(results, name + '-' + width + '.png'), fullPage: true });
      if (width === 980) {
        const pdf = await page.pdf({ format: 'A4', printBackground: true, preferCSSPageSize: true });
        const info = execFileSync('pdfinfo', ['-'], {
          input: pdf,
          encoding: 'utf8',
          env: { ...process.env, LC_ALL: 'C' },
        });
        const pages = Number(info.match(/^Pages:\s+(\d+)/m)?.[1]);
        expect(pages, name).toBe(1);
      }
      await page.close();
    }
  }
  console.log('Offline HTML reports PASS: same standard file, all three verdicts, 375/600/980px, one A4 page each');
  for (const width of [375, 800, 1440]) {
    const page = await visit(preview, width);
    const select = page.locator('#scene'),
      image = page.locator('#image');
    const scenes = await select.locator('option').count();
    expect(scenes).toBeGreaterThanOrEqual(12);
    let checked = 0;
    for (let i = 0; i < scenes; i++) {
      await select.selectOption(String(i));
      for (const theme of ['light', 'dark']) {
        await page.locator('#' + theme).click();
        for (let size = 0; size < (i === 0 ? 3 : 1); size++) {
          if (i === 0) await page.locator('#size').selectOption(String(size));
          const data = await image.evaluate(async (img) => {
            await img.decode();
            return { width: img.naturalWidth, overflow: document.documentElement.scrollWidth - innerWidth };
          });
          if (i === 0) expect(data.width).toBe([1440, 1100, 800][size]);
          expect(data.overflow).toBeLessThanOrEqual(1);
          checked++;
        }
      }
    }
    await page.locator('#next').click();
    await expect(select).toHaveValue('0');
    await page.keyboard.press('ArrowLeft');
    await expect(select).toHaveValue(String(scenes - 1));
    await image.click();
    await expect(image).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press('Escape');
    await expect(image).toHaveAttribute('aria-pressed', 'false');
    await page.close();
    console.log('Offline gallery PASS at', width, 'px, frames', checked);
  }
  expect(problems).toEqual([]);
} finally {
  await browser.close();
}

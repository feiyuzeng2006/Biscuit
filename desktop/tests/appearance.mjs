import { expect } from '@playwright/test';

export async function checkAppearance(page) {
  const root = page.locator('html');
  await page.evaluate(() => { shelf.tab = 'general'; shelf.find = ''; shelf.pick.general = '外观'; showShelf(true); revealDetail($('shelf-pane')); drawShelf(); });
  await expect(page.locator('.opt__name')).toHaveText(['浅色', '深色', '跟随系统']);
  const choose = async name => page.locator('.opt').filter({ has: page.getByText(name, { exact: true }) }).click();
  await page.emulateMedia({ colorScheme: 'light' });
  await choose('深色');
  await expect(root).toHaveAttribute('data-theme', 'dark');
  await page.emulateMedia({ colorScheme: 'dark' });
  await choose('浅色');
  await expect(root).toHaveAttribute('data-theme', 'light');
  await choose('跟随系统');
  await expect(root).toHaveAttribute('data-theme', 'dark');
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(root).toHaveAttribute('data-theme', 'light');
  expect(await page.evaluate(() => localStorage.getItem('feiyu.theme'))).toBe('system');
  // A reload must preserve the preference, not persist the last resolved color.
  await page.reload();
  await page.keyboard.press('Escape');
  await expect(root).toHaveAttribute('data-theme', 'light');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(root).toHaveAttribute('data-theme', 'dark');
  expect(await page.evaluate(() => theme())).toBe('system');
  // Existing skins migrate to a matching brightness without retaining old assets.
  for (const [old, next] of [['retro', 'light'], ['inception', 'dark'], ['unknown', 'system']]) {
    await page.evaluate(value => localStorage.setItem('feiyu.theme', value), old);
    await page.reload();
    await page.keyboard.press('Escape');
    expect(await page.evaluate(() => theme())).toBe(next);
    await expect(root).toHaveAttribute('data-theme', next === 'system' ? 'dark' : next);
  }
  // The already-open terminal updates alongside the page.
  await page.locator('#act-term').click();
  await page.waitForFunction(() => !!document.querySelector('.xterm-screen'));
  for (const name of ['light', 'dark']) {
    await page.evaluate(value => setTheme(value), name);
    const colors = await page.evaluate(() => {
      const css = getComputedStyle(document.documentElement);
      return { terminal: term.options.theme, ratio: term.options.minimumContrastRatio,
        workbench: Object.fromEntries(['text','muted','blue','blue-soft','sidebar','bg','pop','selected','raised','ok','alert','wash']
          .map(key => [key, css.getPropertyValue('--' + key).trim()])),
        floor: css.getPropertyValue('--floor').trim(), key: css.getPropertyValue('--key').trim(),
        foreground: css.getPropertyValue('--text').trim(), risk: css.getPropertyValue('--wash').trim(),
        accent: css.getPropertyValue('--accent').trim() };
    });
    expect(colors.floor).toBe(name === 'dark' ? '#0D0E10' : '#F5F5F7');
    expect(colors.accent).toBe(name === 'dark' ? '#FAFAFB' : '#17181B');
    expect(colors.key).toBe(name === 'dark' ? '#878B94' : '#7B8089');
    expect(colors.risk).toBe(name === 'dark' ? '#221A1D' : '#FFF6F6');
    expect(colors.terminal.background).toBe(colors.floor);
    expect(colors.terminal.foreground).toBe(colors.foreground);
    expect(colors.ratio).toBe(4.5);
    function luminance(hex) {
      const [r, g, b] = [1, 3, 5].map(offset => {
        const channel = parseInt(hex.slice(offset, offset + 2), 16) / 255;
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }
    for (const [ink, surfaces] of Object.entries({
      text: ['bg','sidebar','pop','raised'], muted: ['bg','sidebar','pop','selected','blue-soft','raised'],
      blue: ['bg','sidebar','blue-soft','pop'], ok: ['bg','pop'], alert: ['bg','wash'],
    })) {
      for (const surface of surfaces) {
        const values = [luminance(colors.workbench[ink]), luminance(colors.workbench[surface])];
        expect((Math.max(...values) + .05) / (Math.min(...values) + .05),
          [name, ink, surface].join(' ')).toBeGreaterThanOrEqual(4.5);
      }
    }
    const ansi = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
    for (const name of [...ansi, ...ansi.map(color => 'bright' + color[0].toUpperCase() + color.slice(1))]) {
      expect(colors.terminal[name]).toMatch(/^#[0-9A-F]{6}$/);
      const values = [luminance(colors.terminal[name]), luminance(colors.floor)];
      expect((Math.max(...values) + 0.05) / (Math.min(...values) + 0.05)).toBeGreaterThanOrEqual(4.5);
    }
    await expect.poll(() => page.locator('.side__tab[aria-pressed="true"]').evaluate(
      el => getComputedStyle(el).color)).toBe(name === 'dark' ? 'rgb(239, 243, 252)' : 'rgb(22, 32, 53)');
    await page.evaluate(() => { shelf.tab = 'general'; shelf.pick.general = '外观'; showShelf(true); revealDetail($('shelf-pane')); drawShelf(); });
    await page.screenshot({ path: `test-results/appearance-${name}.png`, animations: 'disabled' });
  }
  await page.evaluate(() => showShelf(false));
  if (await page.locator('#term').isVisible()) await page.locator('#act-term').click();
  console.log('PASS: three appearance choices, live system changes, persistence, legacy migration, terminal colors');
}

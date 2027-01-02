// Linux headless Electron integration test. Substitute work areas, keep real
// window sizing, IPC, renderer layout and menu filtering.
import { _electron as electron, expect } from '@playwright/test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const desktop = fileURLToPath(new URL('../', import.meta.url));
const home = await fs.mkdtemp(path.join(os.tmpdir(), 'biscuit-dialog-'));
const executablePath = process.env.FEIYU_TEST_EXECUTABLE;
const env = { ...process.env, HOME: home, FEIYU_DISABLE_UPDATE_CHECK: '1',
  XDG_CONFIG_HOME: path.join(home, 'config'), XDG_STATE_HOME: path.join(home, 'state'),
  XDG_DATA_HOME: path.join(home, 'data') };
delete env.ELECTRON_RUN_AS_NODE;
if (!executablePath) env.FEIYU_BIN = path.join(desktop, 'build/backend/feiyu-backend');
let app;
try {
  app = await electron.launch({ executablePath, env,
    args: [...(executablePath ? [] : [desktop]), '-w', home, '--ozone-platform=headless', '--disable-gpu'] });
  const page = await app.firstWindow();
  const input = page.locator('#input');
  const bounds = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getBounds());
  await expect(input).toBeVisible();
  // The input mounts before the backend sends the initial session state.
  await expect(page.locator('#model')).not.toHaveText('—');
  for (const [width, height, y, direction] of [
    [1280, 800, 25, 'down'], [1280, 800, 620, 'up'], [380, 310, 12, 'down'],
    [520, 400, 260, 'up'], [320, 240, 12, 'down'], [800, 600, 230, 'down'],
  ]) {
    await input.fill('');
    await expect.poll(async () => (await bounds()).height).toBeLessThan(160);
    await app.evaluate(({ BrowserWindow, screen }, work) => {
      const workArea = { x: 0, y: 0, width: work.width, height: work.height };
      screen.getDisplayMatching = () => ({ workArea });
      BrowserWindow.getAllWindows()[0].setBounds({ x: 38, y: work.y, width: 744, height: 132 });
      screen.emit('display-metrics-changed', {}, { workArea }, ['workArea']);
    }, { width, height, y });
    await page.waitForTimeout(320); // Native move debounce and renderer resize.
    const compact = await bounds();
    await input.fill('/');
    await expect(page.locator('body')).toHaveAttribute('data-grow', direction);
    await expect(page.locator('.palette')).toBeInViewport({ ratio: 1 });
    await expect(page.locator('#send')).toBeInViewport({ ratio: 1 });
    const expanded = await bounds();
    expect(expanded.x).toBeGreaterThanOrEqual(0);
    expect(expanded.y).toBeGreaterThanOrEqual(0);
    expect(expanded.x + expanded.width).toBeLessThanOrEqual(width);
    expect(expanded.y + expanded.height).toBeLessThanOrEqual(height);
    if (width === 1280) {
      const edge = b => direction === 'up' ? b.y + b.height : b.y;
      expect(edge(expanded)).toBe(edge(compact));
    }
    await input.fill('/ver');
    await input.fill('');
    await input.fill('/');
    await page.waitForTimeout(300); // Exceed the delayed collapse interval.
    expect(await bounds()).toEqual(expanded);
  }
  console.log('PASS: dialog anchors, constrained work areas and rapid menu reopening');
} finally {
  await app?.close();
  await fs.rm(home, { recursive: true, force: true });
}

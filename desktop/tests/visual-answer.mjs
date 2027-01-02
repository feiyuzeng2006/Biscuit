// Real Electron, the frozen backend, and an offline streaming provider fixture.
import { _electron as electron, expect } from '@playwright/test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkAccessibility } from './a11y.mjs';
import { dialogueFixture } from './dialogue-fixture.mjs';

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'biscuit-visual-answer-'));
const workspace = path.join(root, 'workspace');
const config = path.join(root, 'config', 'feiyu');
const results = path.join(desktop, 'test-results');
const executable = process.env.FEIYU_TEST_EXECUTABLE;
const env = { ...process.env, HOME: root, XDG_CONFIG_HOME: path.dirname(config),
  XDG_STATE_HOME: path.join(root, 'state'), XDG_DATA_HOME: path.join(root, 'data'),
  FEIYU_DISABLE_UPDATE_CHECK: '1', FEIYU_BIN: path.join(desktop, 'build/backend',
    process.platform === 'win32' ? 'feiyu-backend.exe' : 'feiyu-backend') };
delete env.ELECTRON_RUN_AS_NODE;
if (process.platform === 'win32') {
  env.USERPROFILE = root;
  env.APPDATA = path.join(root, 'AppData', 'Roaming');
  env.LOCALAPPDATA = path.join(root, 'AppData', 'Local');
  await fs.mkdir(env.APPDATA, { recursive: true });
  await fs.mkdir(env.LOCALAPPDATA, { recursive: true });
}
for (const dir of [workspace, config, results]) await fs.mkdir(dir, { recursive: true });

const title = '米与厘米换算';
const prompt = '让我用滑块探索米与厘米的换算';
const summary = '2 米等于 200 厘米。长度每增加 1 米，结果就增加 100 厘米。';
const draft = '请用这次的长度换算值继续计算。';
const answer = {
  title, summary,
  html: `<div class="calculator">
    <div class="control">
      <label for="meters">长度（米）</label>
      <div class="control-row"><input id="meters" type="range" min="1" max="10" step="1" value="2">
        <span id="length">2 米</span></div>
    </div>
    <div class="result"><span>换算结果</span><output for="meters" id="result">200 厘米</output></div>
    <div class="actions"><button id="explain" aria-expanded="false" aria-controls="formula">查看换算式</button>
      <button data-biscuit-draft="${draft}">带入对话</button></div>
    <p class="formula" id="formula" hidden>厘米 = 米 × 100。每增加 1 米，结果增加 100 厘米。</p>
  </div>`,
  css: `.calculator { display: grid; grid-template-columns: minmax(0, 1.3fr) minmax(0, 1fr); gap: 12px 24px; align-items: center; }
    .control label { display: block; margin-bottom: 8px; font-weight: 600; }
    .control-row, .actions { display: flex; align-items: center; gap: 12px; }
    .control-row input { flex: 1; min-width: 70px; }
    .control-row span { min-width: 4em; text-align: right; }
    .result { display: grid; padding: 10px 14px; border-radius: 10px; background: var(--raised); border: 1px solid var(--line); }
    .result output { font-size: 23px; font-weight: 650; }
    .actions { grid-column: 1 / -1; flex-wrap: wrap; }
    button { border: 1px solid var(--line); background: var(--bg); border-radius: 7px; padding: 4px 9px; }
    button:hover { background: var(--raised); }
    .formula { grid-column: 1 / -1; border-top: 1px solid var(--line); margin: 0; padding: 10px 0 1px; }
    @media (max-width: 420px) { .calculator { grid-template-columns: minmax(0, 1fr); } }`,
};

let probeRequests = 0;
const fixture = await dialogueFixture((_count, request) => {
  const last = request.messages.at(-1);
  if (last?.role === 'user' && last.content === prompt) return { text: '拖动滑块查看换算。', calls: [['render_ui', answer]] };
  return { text: last?.role === 'tool' ? '每米是 100 厘米。' : '纯文本回答。' };
}, url => {
  if (url === '/visual-security-probe') probeRequests++;
  return { ok: true };
});
const probe = new URL('/visual-security-probe', fixture.url).href;
answer.js = `
  const slider = document.getElementById('meters');
  slider.addEventListener('input', () => {
    document.getElementById('length').textContent = slider.value + ' 米';
    document.getElementById('result').value = (slider.value * 100) + ' 厘米';
  });
  document.getElementById('explain').addEventListener('click', (event) => {
    const formula = document.getElementById('formula');
    formula.hidden = !formula.hidden;
    event.currentTarget.setAttribute('aria-expanded', String(!formula.hidden));
  });
  const checks = document.body.dataset;
  function inaccessible(read) { try { read(); return false; } catch (error) { return error.name === 'SecurityError'; } }
  checks.isolation = String(inaccessible(() => parent.document) && inaccessible(() => top.feiyuDesktop)
    && typeof window.feiyuDesktop === 'undefined' && inaccessible(() => localStorage.length));
  document.addEventListener('securitypolicyviolation', event => { if (event.violatedDirective === 'connect-src') checks.csp = 'blocked'; });
  fetch(${JSON.stringify(probe)}).then(() => { checks.fetch = 'allowed'; }, () => { checks.fetch = 'blocked'; });
  parent.postMessage({ type: 'biscuit-ui:draft', text: 'forged' }, '*');
  top.postMessage({ type: 'biscuit-ui:resize', height: 680 }, '*');
`;

let app, page;
const errorMessages = [];
const card = () => page.locator('#stream article.visual-answer', { hasText: title });
const control = () => card().locator('iframe');
const host = () => page.frameLocator('iframe.visual-answer__frame');
const widget = () => host().frameLocator('iframe');
const widgetPage = () => page.frames().find(frame => frame.url() === 'about:srcdoc');
const input = () => page.locator('#input');
const options = () => page.locator('#shelf-pane').getByRole('button');

async function launch(resume = false) {
  app = await electron.launch({ ...(executable ? { executablePath: executable } : {}),
    args: [...(executable ? [] : [desktop]), '-w', workspace, ...(resume ? ['--resume'] : []),
      ...(process.env.BISCUIT_HEADLESS ? ['--ozone-platform=headless', '--disable-gpu'] : [])], env, timeout: 30000 });
  page = await app.firstWindow();
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => errorMessages.push(error.message));
  await expect(page.locator('#s-ver')).not.toHaveText('—', { timeout: 30000 });
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
}

async function openVisualSetting() {
  await input().fill('/visual');
  await expect(page.locator('#palette')).toBeVisible();
  await page.locator('#palette [role=option]').filter({ hasText: '/visual' }).first().click();
  await expect(page.locator('[data-icard-key="setting-visual_mode"]')).toBeVisible();
}

async function send(text) {
  await input().fill(text);
  await page.locator('#send').click();
}

try {
  await fs.writeFile(path.join(config, 'models.json'), JSON.stringify({
    offline: { kind: 'openai', model: 'offline', key: 'synthetic', base_url: fixture.url },
  }));
  await fs.writeFile(path.join(config, 'state.json'), JSON.stringify({ last: 'offline' }));
  await launch();
  await send(prompt);
  await expect(page.locator('#stream')).toContainText('每米是 100 厘米。', { timeout: 30000 });
  await expect(card()).toHaveCount(1);
  await expect(control()).toHaveAttribute('sandbox', 'allow-scripts');
  await expect(host().locator('iframe')).toHaveAttribute('sandbox', 'allow-scripts');
  await expect(widget().locator('#result')).toHaveText('200 厘米');
  await expect(widget().locator('body')).toHaveAttribute('data-isolation', 'true');
  await expect(widget().locator('body')).toHaveAttribute('data-csp', 'blocked');
  await expect(widget().locator('body')).toHaveAttribute('data-fetch', 'blocked');
  expect(probeRequests).toBe(0);
  expect(fixture.requests[0].tools.some(tool => tool.function.name === 'render_ui')).toBe(true);

  const slider = widget().getByRole('slider', { name: '长度（米）' });
  await slider.press('ArrowRight');
  await expect(widget().locator('#result')).toHaveText('300 厘米');
  const height = () => control().evaluate(frame => frame.clientHeight);
  await expect.poll(height).toBeGreaterThan(48);
  const initialHeight = await height();
  expect(initialHeight).toBeLessThan(680);
  await expect.poll(() => widgetPage().evaluate(() => document.documentElement.scrollHeight <= innerHeight)).toBe(true);
  const explain = widget().getByRole('button', { name: '查看换算式' });
  await explain.click();
  await expect(widget().locator('#formula')).toBeVisible();
  await expect.poll(height).toBeGreaterThan(initialHeight);
  await explain.press('Enter');
  await expect(widget().locator('#formula')).toBeHidden();
  await expect.poll(height).toBe(initialHeight);

  const draftButton = widget().getByRole('button', { name: '带入对话' });
  await draftButton.evaluate(button => button.click());
  await expect(input()).toHaveValue('');
  await draftButton.click();
  await expect(input()).toHaveValue(draft);
  expect(fixture.requests).toHaveLength(2);
  await input().fill('');

  for (const theme of ['light', 'dark']) {
    if (theme === 'dark') {
      await input().fill('/theme dark');
      await input().press('Enter');
    }
    await expect(widget().locator('html')).toHaveAttribute('data-theme', theme);
    await expect(widget().locator('#result')).toHaveText('300 厘米');
    expect(await widgetPage().evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--bg')))
      .toBe(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--bg')));
    await checkAccessibility(page, `${theme}-intelligent-ui-conversation`);
    await checkAccessibility(widgetPage(), `${theme}-intelligent-ui-widget`);
    await page.screenshot({ path: path.join(results, `biscuit-${theme}-intelligent-ui.png`), animations: 'disabled' });
  }
  await card().getByRole('button', { name: '查看摘要' }).click();
  await expect(card()).toContainText(summary);
  await expect(control()).toBeHidden();
  await card().getByRole('button', { name: '展开交互视图' }).click();
  await expect(widget().locator('#result')).toHaveText('300 厘米');

  // Exercise streaming skeleton preview + native declarative blocks (controls + reactive chart + diagram + compare).
  await page.evaluate(() => handle({ kind: 'tool_progress', name: 'render_ui', size: 1536 }));
  const skeleton = page.locator('#stream .visual-answer--loading');
  await expect(skeleton).toBeVisible();
  await expect(skeleton).toContainText('正在构建交互视图…');
  await expect(skeleton).toContainText('1.5 KB');

  const nativeTitle = '复利增长与注意力机制';
  await page.evaluate(title => handle({
    kind: 'visual_answer',
    answer: {
      title,
      subtitle: '拖动参数实时重算 10 年曲线，或点击节点查看原理。',
      summary: '10 万本金按 5% 年化复利 10 年后约 16.29 万。',
      blocks: [
        {
          type: 'controls',
          inputs: [
            { id: 'p', label: '初始本金', kind: 'range', min: 1, max: 50, step: 1, value: 10, unit: '万' },
            { id: 'r', label: '年化收益', kind: 'range', min: 1, max: 12, step: 1, value: 5, unit: '%' },
            { id: 'compound', label: '计息方式', kind: 'segment',
              options: [{ label: '复利', value: 1 }, { label: '单利', value: 0 }], value: 1 },
          ],
          outputs: [
            { label: '10 年后总额', expr: 'compound ? p * pow(1 + r / 100, 10) : p * (1 + r / 100 * 10)', unit: '万', decimals: 2, tone: 'accent' },
            { label: '累计收益', expr: '(compound ? p * pow(1 + r / 100, 10) : p * (1 + r / 100 * 10)) - p', unit: '万', decimals: 2, tone: 'ok' },
          ],
          chart: {
            title: '10 年资产变化',
            kind: 'area',
            steps: 10,
            label_prefix: '第',
            label_suffix: '年',
            series: [
              { name: '资产总额', expr: 'compound ? p * pow(1 + r / 100, step) : p * (1 + r / 100 * step)', tone: 'blue' },
              { name: '初始本金', expr: 'p', tone: 'muted' },
            ],
            unit: '万',
          },
          draft_template: '本金 {{p}} 万、年化 {{r}}% 时 10 年总额为 {{out0}} 万，请分析风险。',
        },
        {
          type: 'diagram',
          title: 'Attention 三步流',
          layout: 'flow',
          nodes: [
            { id: 'qkv', label: 'Q / K / V 投影', badge: 'Step 1', summary: '线性映射输入向量', details: '分别乘以三个投影矩阵，准备相关性计算。', next: ['score'] },
            { id: 'score', label: '缩放点积', badge: 'Step 2', summary: 'QKᵀ / √dₖ + Softmax', details: '除以 √dₖ 防止梯度饱和，输出归一化注意力权重。', next: ['out'], draft: '详细推导缩放点积注意力的方差保持性质' },
            { id: 'out', label: '加权汇聚', badge: 'Step 3', summary: '权重与 V 相乘输出上下文' },
          ],
        },
      ],
    },
  }), nativeTitle);
  await expect(skeleton).toHaveCount(0);
  const nativeCard = page.locator('#stream article.visual-answer', { hasText: nativeTitle });
  await expect(nativeCard).toBeVisible();
  const nativeFrame = nativeCard.locator('iframe');
  await expect(nativeFrame).toHaveAttribute('sandbox', 'allow-scripts');
  const nativeWidget = nativeCard.frameLocator('iframe.visual-answer__frame').frameLocator('iframe');
  await expect(nativeWidget.locator('.bui-metric__val').first()).toHaveText('16.29 万');
  await nativeWidget.getByRole('button', { name: '单利', exact: true }).click();
  await expect(nativeWidget.locator('.bui-metric__val').first()).toHaveText('15 万');
  await nativeWidget.getByRole('button', { name: '下一步', exact: true }).click();
  await expect(nativeWidget.locator('.bui-diagram__step')).toHaveText('2 / 3');
  await expect(nativeWidget.locator('.bui-inspector__body')).toContainText('除以 √dₖ');
  await nativeWidget.getByRole('button', { name: '将当前参数带入对话' }).click();
  await expect(input()).toHaveValue('本金 10 万、年化 5% 时 10 年总额为 15 万，请分析风险。');
  await input().fill('');
  const nativeWidgetPage = () => page.frames().filter(f => f.url() === 'about:srcdoc').at(-1);
  for (const theme of ['dark', 'light']) {
    const cur = await page.locator('html').getAttribute('data-theme');
    if (cur !== theme) {
      await input().fill('/theme ' + theme);
      await input().press('Enter');
    }
    await expect(nativeWidget.locator('html')).toHaveAttribute('data-theme', theme);
    await checkAccessibility(nativeWidgetPage(), `${theme}-native-intelligent-ui-widget`);
    await page.screenshot({ path: path.join(results, `biscuit-${theme}-native-intelligent-ui.png`), animations: 'disabled' });
  }
  await input().fill('/theme dark');
  await input().press('Enter');

  // Exercise renderer validation independently of the Python validation cases.
  await page.evaluate(() => handle({ kind: 'visual_answer', answer: {
    title: '备用回答', summary: '仍可阅读摘要。', html: '<img src="https://example.test/image.png">',
  } }));
  const fallback = page.getByRole('article', { name: '备用回答' });
  await expect(fallback).toContainText('仍可阅读摘要。');
  await expect(fallback.locator('iframe')).toHaveCount(0);

  await page.keyboard.press('Control+n');
  await expect(card()).toHaveCount(0);
  await input().fill('/sessions');
  await page.locator('#palette [role=option]').filter({ hasText: '/sessions' }).first().click();
  await page.locator('[data-icard-key="sessions"] .icard__choice').filter({ hasText: prompt }).first().click();
  await expect(widget().locator('#result')).toHaveText('200 厘米');
  await openVisualSetting();
  await checkAccessibility(page, 'dark-intelligent-ui-settings');
  await page.locator('[data-icard-key="setting-visual_mode"] .icard__choice').filter({ hasText: '仅纯文本' }).click();
  await expect(card()).toContainText(summary);
  await expect(control()).toHaveCount(0);
  await app.close();

  await launch(true);
  await expect(card()).toContainText(summary);
  await expect(control()).toHaveCount(0);
  await send('验证纯文本模式');
  await expect(page.locator('#stream')).toContainText('纯文本回答。', { timeout: 30000 });
  const latest = fixture.requests.at(-1);
  expect(latest.tools.some(tool => tool.function.name === 'render_ui')).toBe(false);
  expect(JSON.stringify(latest.messages.filter(message => message.role === 'system'))).not.toContain('可用 render_ui');
  await input().fill('/theme');
  await page.locator('#palette [role=option]').filter({ hasText: '/theme' }).first().click();
  await page.locator('[data-icard-key="setting-theme"] .icard__choice').filter({ has: page.locator('.icard__label', { hasText: /^浅色$/ }) }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await openVisualSetting();
  await checkAccessibility(page, 'light-intelligent-ui-settings');
  await page.locator('[data-icard-key="setting-visual_mode"] .icard__choice').filter({ hasText: '自动' }).click();
  await expect(widget().locator('#result')).toHaveText('200 厘米');
  await widgetPage().evaluate(url => location.assign(url), probe);
  await expect(control()).toHaveCount(0);
  await expect(card()).toContainText(summary);
  expect(errorMessages).toEqual([]);
  expect(probeRequests).toBe(0);
  console.log('PASS: sandboxed Intelligent UI, resize, theme, trusted drafts, accessibility and persistent sessions');
} finally {
  await app?.close().catch(() => {});
  await fixture.close();
  await fs.rm(root, {recursive: true, force: true});
}

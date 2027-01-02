// End-to-end test for Biscuit 3-Layer RSI (/evolve inline streaming terminal card).
import { _electron as electron, expect } from '@playwright/test';
import { checkAccessibility } from './a11y.mjs';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const resultsDir = path.join(desktop, 'test-results');
await fs.mkdir(resultsDir, { recursive: true });

const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'biscuit-evolve-test-'));
const workspace = path.join(temporary, 'repo');
await fs.mkdir(workspace, { recursive: true });
await fs.writeFile(path.join(workspace, 'app.py'), 'def add(a, b):\n    return a + b\n');
execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: workspace });
execFileSync('git', ['config', 'user.email', 'test@biscuit.local'], { cwd: workspace });
execFileSync('git', ['config', 'user.name', 'Biscuit Test'], { cwd: workspace });
execFileSync('git', ['add', '.'], { cwd: workspace });
execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: workspace });

const env = {
  ...process.env,
  FEIYU_DISABLE_UPDATE_CHECK: '1',
  HOME: temporary,
  XDG_CONFIG_HOME: path.join(temporary, 'config'),
  XDG_STATE_HOME: path.join(temporary, 'state'),
  XDG_DATA_HOME: path.join(temporary, 'data'),
  FEIYU_BIN: process.env.FEIYU_TEST_EXECUTABLE
    ? '/nonexistent-backend-override'
    : path.join(desktop, 'build/backend', process.platform === 'win32' ? 'feiyu-backend.exe' : 'feiyu-backend'),
  SHELL: '/bin/sh',
};
delete env.ELECTRON_RUN_AS_NODE;

let application;
try {
  application = await electron.launch({
    ...(process.env.FEIYU_TEST_EXECUTABLE ? { executablePath: process.env.FEIYU_TEST_EXECUTABLE } : {}),
    args: [
      ...(process.env.FEIYU_TEST_EXECUTABLE ? [] : [desktop]),
      '-w', workspace,
      ...(process.env.BISCUIT_HEADLESS ? ['--ozone-platform=headless', '--disable-gpu'] : []),
    ],
    env,
    timeout: 30000,
  });

  const page = await application.firstWindow();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', err => { errors.push(err.message); console.error('Renderer error:', err.stack); });

  await expect(page.locator('#s-ver')).not.toHaveText('—', { timeout: 30000 });

  // Open /evolve via composer
  const input = page.locator('#input');
  await input.fill('/evolve');
  await input.press('Enter');

  const card = page.getByRole('article', { name: '自我进化 · RSI' }).last();
  await expect(card).toBeVisible();
  await expect(card.locator('.rsi-tabs')).toBeVisible();
  await expect(page.locator('dialog[open]')).toHaveCount(0);

  // Layer 1: Reflect explicit lesson -> approve -> appears in skill fitness
  await card.getByRole('textbox', { name: '自进化经验或避坑规则' }).fill('优先用隔离虚拟环境运行测试');
  await card.getByRole('button', { name: '反思生成提案' }).click();
  await expect(card.getByRole('button', { name: '批准启用' }).first()).toBeVisible();

  // Capture Light theme L1 screenshot + axe audit
  await page.waitForTimeout(350);
  await page.screenshot({ path: path.join(resultsDir, 'biscuit-light-evolve.png') });
  await checkAccessibility(page, 'evolve-l1-light');

  await card.getByRole('button', { name: '批准启用' }).first().click();
  await expect(card).toContainText('已安装技能适应度（1）');

  // Layer 2: Switch to Code Self-Evolution tab -> check Immutable Core + create isolated worktree
  await card.getByRole('tab', { name: 'L2 代码自改' }).click();
  await card.locator('.rsi-core summary').click();
  await expect(card.locator('.rsi-core')).toContainText('feiyu/permissions.py');
  await expect(card.locator('.rsi-core')).toContainText('feiyu/rsi.py');
  await expect(card.locator('.rsi-core')).toContainText('feiyu/autoverify.py');

  await card.getByRole('textbox', { name: '自我改进目标' }).fill('优化工具输出摘要');
  await card.getByRole('textbox', { name: '确定性校验命令' }).fill('python3 -c "import app; assert app.add(1, 2) == 3"');
  await card.getByRole('button', { name: '创建隔离 Worktree' }).click();
  await expect(card).toContainText('rsi/evo-');

  // Switch to Dark theme and capture Dark L2 screenshot + axe audit
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'dark';
    document.documentElement.style.colorScheme = 'dark';
  });
  await page.waitForTimeout(250);
  await page.screenshot({ path: path.join(resultsDir, 'biscuit-dark-evolve.png') });
  await checkAccessibility(page, 'evolve-l2-dark');

  // Clean up created worktree via UI 清理 button
  await card.getByRole('button', { name: '清理' }).first().click();
  await expect(card).toContainText('隔离分支提案（0）');

  // Layer 3: Switch to Eval tab -> add deterministic case -> run A/B eval suite
  await card.getByRole('tab', { name: 'L3 评测闭环' }).click();
  await card.getByRole('textbox', { name: '新增评测名称' }).fill('add 函数正确性回归');
  await card.getByRole('textbox', { name: '确定性校验命令' }).fill('python3 -c "import app; assert app.add(2, 3) == 5"');
  await card.getByRole('button', { name: '添加' }).click();
  await expect(card).toContainText('add 函数正确性回归');

  await card.getByRole('button', { name: '运行 A/B 评测' }).click();
  await expect(card.locator('.rsi-report')).toContainText('基线 1/1 → 候选 1/1');
  await checkAccessibility(page, 'evolve-l3-dark');

  // Verify /verify inline card states built-in Auto-Verifier is locked on & cannot be disabled
  await input.fill('/verify');
  await input.press('Enter');
  const verifyCard = page.getByRole('article', { name: '校验命令' }).last();
  await expect(verifyCard).toBeVisible();
  await expect(verifyCard).toContainText('内置三层自动验证器');
  await expect(verifyCard).toContainText('不可关闭');
  await checkAccessibility(page, 'verify-locked-dark');

  // Verify live OpenUI Lang Generative UI rendering (Card + TagBlock + Table + BarChart + @ToAssistant button)
  const sampleOpenUILang = [
    'root = Card([header, tags, tbl, chart, acts])',
    'header = CardHeader("模型性能对比", "OpenUI Lang 原生流式组件渲染")',
    'tags = TagBlock(["OpenUI 组件库", "省 67% Token"], "sm")',
    'tbl = Table([Col("模型", ["DeepSeek V4", "Kimi K3.2", "Grok 4.7"]), Col("速度", ["极快", "快", "中"]), Col("适用", ["高频编码", "长文档", "深度推理"])])',
    'chart = BarChart(["DeepSeek", "Kimi", "Grok"], [Series("吞吐 (tok/s)", [118, 92, 68])])',
    'acts = Buttons([Button("按成本再对比一次", @ToAssistant("请按每百万 Token 价格再对比这三款模型"), "secondary")])',
  ].join('\n');

  await page.evaluate((code) => {
    const stream = document.getElementById('stream');
    const host = document.createElement('article');
    host.className = 'visual-answer';
    host.setAttribute('aria-label', 'OpenUI 生成式视觉回答');
    const inner = document.createElement('div');
    host.append(inner);
    stream.append(host);
    window.BiscuitOpenUI.mountOpenUIAnswer(inner, {
      code,
      summary: 'DeepSeek V4 吞吐最高，适合高频编码。',
      isStreaming: false,
      onDraft: (txt) => {
        const el = document.getElementById('input');
        el.value = txt;
        el.dispatchEvent(new Event('input', { bubbles: true }));
      },
    });
    host.scrollIntoView({ block: 'end' });
  }, sampleOpenUILang);

  const genCard = page.getByRole('article', { name: 'OpenUI 生成式视觉回答' });
  await expect(genCard).toContainText('模型性能对比');
  await expect(genCard).toContainText('DeepSeek V4');
  await expect(genCard).toContainText('省 67% Token');
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(resultsDir, 'biscuit-dark-openui-genui.png') });
  await checkAccessibility(page, 'openui-genui-dark');

  // Click @ToAssistant OpenUI button -> inserts follow-up draft into floating composer
  await genCard.getByRole('button', { name: '按成本再对比一次' }).click();
  await expect(input).toHaveValue('请按每百万 Token 价格再对比这三款模型');

  // Switch back to Light theme and screenshot Light OpenUI GenUI card
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'light';
    document.documentElement.style.colorScheme = 'light';
  });
  await page.waitForTimeout(250);
  await page.screenshot({ path: path.join(resultsDir, 'biscuit-light-openui-genui.png') });
  await checkAccessibility(page, 'openui-genui-light');

  if (errors.length) throw new Error('Renderer errors: ' + errors.join('; '));
  console.log('PASS /evolve 3-layer RSI end-to-end');
} finally {
  if (application) await application.close().catch(() => {});
  await fs.rm(temporary, { recursive: true, force: true }).catch(() => {});
}

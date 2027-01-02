import { expect } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';

const screenshot = (page, name) => page.screenshot({
  path: `test-results/stargaze-${name}.png`, animations: 'disabled',
});
const themes = ['dark', 'light'];

export async function resize(application, page, width, height) {
  await application.evaluate(({ BrowserWindow }, size) => {
    const window = BrowserWindow.getAllWindows()[0];
    window.unmaximize();
    window.setContentSize(...size);
  }, [width, height]);
  await expect.poll(async () => page.evaluate(({ width, height }) =>
    Math.max(Math.abs(innerWidth - width), Math.abs(innerHeight - height)), { width, height }))
    .toBeLessThanOrEqual(process.platform === 'win32' ? 2 : 0);
}

export async function checkWelcome(application, page) {
  const original = await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getContentSize());
  const input = page.locator('#input');
  await mkdir('test-results', { recursive: true });
  await expect(page.locator('.files-panel')).toBeHidden();
  await expect(page.locator('#conversation')).toHaveAttribute('data-welcome', '');
  await expect(page.locator('body')).toHaveAttribute('data-stage', 'prompt');
  await expect(page.locator('.map-locations, .edge, .orbit')).toHaveCount(0);
  await expect(page.locator('#input')).toHaveCount(1);
  await page.evaluate(() => {
    window.homeMessages = [];
    window.homeSend = send;
    send = (message, ...args) => {
      homeMessages.push(message);
      if (message.op === 'prompt') { queueMicrotask(args[1]); return true; }
      return homeSend(message, ...args);
    };
  });
  try {
    for (const [width, height] of [[1440, 920], [800, 560]]) {
      await resize(application, page, width, height);
      for (const theme of themes) {
        await page.evaluate(theme => setTheme(theme), theme);
        await expect(page.locator('#send')).toBeDisabled();
        const g = await page.evaluate(() => {
          const box = document.querySelector('.composer__box').getBoundingClientRect();
          const area = conversation.getBoundingClientRect();
          return { height: box.height,
            centeredY: Math.abs((box.top + box.bottom) / 2 - (area.top + area.bottom) / 2) < area.height * 0.2,
            twoRows: inputEl.getBoundingClientRect().bottom <= document.querySelector('#send').getBoundingClientRect().top,
            dx: (box.left + box.right - area.left - area.right) / 2,
            outline: getComputedStyle(document.querySelector('.composer__box')).outlineStyle };
        });
        expect(g.height).toBeGreaterThanOrEqual(70);
        expect(g.height).toBeLessThanOrEqual(110);
        expect(g.centeredY && g.twoRows).toBe(true);
        expect(Math.abs(g.dx)).toBeLessThanOrEqual(1);
        expect(g.outline).toBe('none');
        await screenshot(page, `welcome-${theme}-${width}x${height}`);
      }
    }
    await page.locator('#attach').focus();
    await page.keyboard.press('Tab');
    await expect(input).toBeFocused();
    await expect(page.locator('.composer__box')).toHaveCSS('outline-style', 'solid');
    await input.click();
    await expect(page.locator('.composer__box')).toHaveCSS('outline-style', 'none');
    await input.fill('跑一遍测试');
    await expect(input).toHaveValue('跑一遍测试');
    await expect(input).toBeFocused();
    expect(await page.evaluate(() => homeMessages.filter(message => message.op === 'prompt').length)).toBe(0);
    await input.press('Enter');
    await expect(input).toHaveValue('');
    expect(await page.evaluate(() => homeMessages.filter(message => message.op === 'prompt').length)).toBe(1);
    await page.locator('#theme-toggle').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await page.locator('#theme-toggle').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await page.locator('#act-term').click();
    await expect(page.locator('#term')).toBeVisible();
    await page.locator('#term-close').click();
    await expect(page.locator('#term')).toBeHidden();
    await input.fill('/models');
    await page.locator('#palette [role=option]').filter({ hasText: '/models' }).first().click();
    await expect(page.locator('[data-icard-key="models"]')).toBeVisible();
    await expect(page.locator('[data-icard-key="models"] .icard__title')).toHaveText('模型与接入');
    await expect(page.locator('body')).toHaveAttribute('data-stage', 'stream');
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-icard-key="models"]')).toHaveCount(0);
    await expect(page.locator('body')).toHaveAttribute('data-stage', 'prompt');
    await expect(input).toBeFocused();
  } finally {
    await page.evaluate(() => {
      send = homeSend;
      studio.update({ needDesk: false, status: thinkingStatus });
      setTheme('system');
      inputEl.focus();
    });
    await resize(application, page, ...original);
  }
  console.log('PASS: pure prompt dialog, upward stream extension, explicit submission, draft insertion and terminal variants');
}

export async function checkFilesAndTerminal(application, page) {
  const original = await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getContentSize());
  const readme = page.locator('.files-list').getByRole('button', { name: 'README.md', exact: true });
  const filter = page.getByRole('searchbox', { name: '筛选文件' });
  await expect(page.locator('#term')).toBeVisible();
  await expect(page.locator('.file-preview')).toContainText('Electron + Python agent.');
  await filter.fill('no-such-file');
  await expect(page.getByText('没有匹配的条目')).toBeVisible();
  await page.getByRole('button', { name: '清空筛选' }).click();
  await expect(readme).toBeVisible();
  const other = page.locator('.files-list').getByRole('button', { name: 'summary.py', exact: true });
  await other.click();
  await expect(page.locator('.file-preview')).toContainText('print(sum(visits))');
  const list = page.getByRole('tablist', {name:'已打开的文件'});
  await expect(list.getByRole('tab')).toHaveCount(2);
  await expect(list.getByRole('button')).toHaveCount(0);
  // Close controls are ARIA siblings. Check alignment as well as keyboard order.
  const aligned = await page.locator('.file-tabs').evaluate(node => {
    const controls = [...node.querySelectorAll('.file-close')];
    const tabs = [...node.querySelectorAll('[role="tab"]')];
    return controls.length === tabs.length && controls.every((control, i) => {
      const c = control.getBoundingClientRect(), t = tabs[i].getBoundingClientRect();
      return c.left > (t.left + t.right) / 2 && c.right <= t.right &&
        c.width >= 24 && c.top >= t.top && c.bottom <= t.bottom;
    });
  });
  expect(aligned).toBe(true);
  await page.getByRole('tab', { name: 'summary.py' }).press('Tab');
  await expect(page.getByRole('button', {name:'关闭 summary.py'})).toBeFocused();
  await page.getByRole('tab', { name: 'summary.py' }).press('ArrowLeft');
  await expect(page.getByRole('tab', { name: 'README.md' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.file-preview pre code')).toContainText('Electron + Python agent.');
  expect(await page.locator('.preview-gutter').evaluate(el => getComputedStyle(el).userSelect)).toBe('none');
  try {
    await other.click();
    await expect(page.locator('.file-preview')).toContainText('print(sum(visits))');
    for (const [width, height] of [[1440, 920], [800, 560]]) {
      await resize(application, page, width, height);
      for (const theme of themes) {
        await page.evaluate(theme => setTheme(theme), theme);
        await page.locator('#input').click({ trial: true });
        await expect.poll(() => page.evaluate(() => bottomGap())).toBeLessThanOrEqual(1);
        await screenshot(page, `terminal-files-${theme}-${width}x${height}`);
      }
    }

    // The shell variable lives in the underlying PTY process through three open/close cycles.
    const write = data => page.evaluate(data => window.feiyuDesktop.core.invoke('term_write', { data }), data);
    const windows = process.platform === 'win32';
    await write(windows ? 'set BISCUIT_PTY_TAG=same_process_123\r' : 'BISCUIT_PTY_TAG=same_process_123\n');
    for (let n = 0; n < 3; n++) {
      await page.locator('#term-close').click();
      await expect(page.locator('#term')).toBeHidden();
      await page.locator('#act-term').click();
    }
    await write(windows ? 'echo %BISCUIT_PTY_TAG%\r' : 'printf "%s\\n" "$BISCUIT_PTY_TAG"\n');
    await expect.poll(() => page.locator('.xterm-rows').innerText()).toMatch(/^same_process_123\s*$/m);
    await resize(application, page, 1440, 920);
    await page.locator('.files-list').getByRole('button', { name: 'fixtures' }).click();
    const long = page.locator('.files-list').getByRole('button', { name: 'long.txt' });
    const quick = page.locator('.files-list').getByRole('button', { name: 'item-1.txt' });
    await expect(long).toBeVisible();
    await page.evaluate(() => {
      const click = name => [...document.querySelectorAll('.file-row')].find(row => row.title.endsWith(name)).click();
      click('long.txt');
      click('item-1.txt');
    });
    await expect(page.locator('.file-preview pre code')).toHaveText('File 1');
    await long.click();
    await expect(page.locator('.file-preview pre code')).toContainText('last line');
    expect(await page.locator('.file-preview code').evaluate(el => el.childNodes.length)).toBe(1);
    await page.locator('.file-preview').evaluate(el => { el.scrollTop = el.scrollHeight; });
    await expect(page.locator('.preview-gutter')).toContainText('100001');
    for (let index = 2; index <= 9; ++index) {
      await page.locator('.files-list').getByRole('button', { name: 'item-' + index + '.txt' }).click();
    }
    await expect(page.getByRole('tab')).toHaveCount(8);
    await expect(page.getByRole('tab', { name: 'item-9.txt' })).toHaveAttribute('aria-selected', 'true');
    await page.getByRole('tab', { name: 'item-9.txt' }).press('Delete');
    await expect(page.getByRole('tab', { name: 'item-8.txt' })).toBeFocused();
    await page.getByRole('button', { name: '上一级目录' }).click();
    await expect(quick).toBeHidden();
  } finally {
    await page.evaluate(() => setTheme('system'));
    await resize(application, page, ...original);
  }
  console.log('PASS: filtering, eight tabs, out-of-order file previews, 100001-line preview, and independent PTY persistence');
}

const ready = { kind: 'status', ready: true, name: 'offline', mode: 'default',
  context: 900, context_limit: 5000, cost: 0.08, thinking: { effort: 'xhigh', enabled: true } };
const risky = { kind: 'ask', id: 8001, type: 'approve', name: 'bash', label: '运行命令',
  target: 'exports/last-week/', args: { command: 'rm -rf exports/last-week/' } };

export async function checkExecution(application, page) {
  const original = await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getContentSize());
  await resize(application, page, 1440, 920);
  if (await page.locator('.files-panel').isVisible()) await page.locator('#act-files').click();
  await page.evaluate(state => {
    window.sendBeforeTrace = send;
    window.traceWrites = [];
    window.rejectReply = true;
    send = (message, failed, acknowledged) => {
      traceWrites.push(message);
      if (message.op === 'reply' && rejectReply) {
        // Real IPC rejects a malformed line before it reaches the backend.
        window.feiyuDesktop.core.invoke('send', { line: '' }).then(acknowledged, failed);
      } else if (message.op === 'reply') queueMicrotask(acknowledged);
      else if (message.op === 'thinking_level') queueMicrotask(() => handle({
        ...state, thinking: { enabled: true, effort: message.level, overridden: true },
      }));
      return true;
    };
    handle({ kind: 'cleared' });
    handle({ ...state, busy: true });
    handle({ kind: 'turn_start', text: '帮我检查夜读周报的导出目录，把上周的临时文件清掉。' });
    handle({ kind: 'thinking', size: 16 });
    handle({ kind: 'thinking', size: 31, delta: '先核对文件，再确定清理范围。' });
    handle({ kind: 'text', delta: '我会先核对文件清单，保留原始记录和正式周报。' });
    handle({ kind: 'tool_start', id: 'initial', name: 'bash', label: '运行命令', target: 'ls -lh exports/last-week/' });
    handle({ kind: 'tool_progress', id: 'initial', size: 118 });
    handle({ kind: 'execution_start', call_id: 'initial', name: 'bash' });
    handle({ kind: 'execution_end', call_id: 'initial', name: 'bash', state: 'completed' });
    handle({ kind: 'tool_result', id: 'initial', summary: '找到 13 个文件', detail:
      Array.from({ length: 13 }, (_, index) => ({ kind: index === 0 ? '+' : index === 1 ? '-' : '', text: 'export-' + (index + 1) + '.html' })) });
    handle({ kind: 'text', delta: '临时导出在 `exports/last-week/`，正式周报在 `reports/`。' });
    for (let index = 0; index < 4; index++) handle({
      kind: 'tool_start', id: 'parallel-' + index, name: 'read_file', label: '读取文件', target: 'reports/weekly-' + index + '.md',
    });
  }, ready);
  const ask = page.locator('.ask--danger');
  const replyCount = () => page.evaluate(() => traceWrites.filter(message => message.op === 'reply').length);
  try {
    await page.evaluate(event => {
      handle({ kind: 'preview', rows: [{ kind: '-', text: 'preview.html' }, { kind: '+', text: '保留 reports/' }] });
      handle(event);
      handle(event);
      inputEl.focus();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true }));
    }, risky);
    await expect(ask).toHaveCount(1);
    await expect(ask).toContainText(risky.args.command);
    await expect(ask).not.toHaveAttribute('data-armed', '1');
    expect(await replyCount()).toBe(0);
    await expect(ask).toHaveAttribute('data-armed', '1');

    const trigger = page.locator('#thinking-control .trigger');
    const levelBtn = page.locator('#thinking-control .level').first();
    await trigger.click();
    await expect(levelBtn).toBeDisabled();
    await expect(trigger).toBeFocused();
    await expect(page.locator('#thinking-control .locked')).toBeVisible();
    expect(await page.evaluate(() => traceWrites.filter(message => message.op === 'thinking_level').length)).toBe(0);
    await page.keyboard.press('2');
    expect(await replyCount()).toBe(0);
    for (const theme of themes) {
      await page.evaluate(theme => setTheme(theme), theme);
      await expect(ask.getByRole('button', { name: '拒绝' })).toBeVisible();
      await expect.poll(() => page.evaluate(() => {
        const bar = $('thinking-control').shadowRoot.querySelector('.pop').getBoundingClientRect();
        return bar.top - document.querySelector('.ask--danger').getBoundingClientRect().bottom;
      })).toBeGreaterThanOrEqual(12);
      await screenshot(page, `execution-${theme}-1440x920`);
    }
    await resize(application, page, 800, 560);
    for (const theme of themes) {
      await page.evaluate(theme => setTheme(theme), theme);
      await ask.getByRole('button', { name: '拒绝' }).click({ trial: true });
      await screenshot(page, `execution-${theme}-800x560`);
    }
    await application.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].webContents.send('feiyu://update', {
        phase: 'error', latest: '99.0.0', message: '测试传输中断 · ' + 'long_transfer_error_'.repeat(30),
      });
    });
    await expect(page.locator('#update-details [role="alert"]')).toContainText('测试传输中断');
    await ask.getByRole('button', { name: '拒绝' }).click({ trial: true });
    await page.locator('#update-slot .update-entry').focus();
    await page.keyboard.press('2');
    expect(await replyCount()).toBe(0);
    await screenshot(page, 'execution-update-error-800x560');
    await page.keyboard.press('Escape');
    await expect(page.locator('#update-details')).toBeHidden();
    await application.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].webContents.send('feiyu://update', { phase: 'idle' });
    });
    await resize(application, page, 1440, 920);
    await page.locator('#input').fill('输入法数字保护测试');
    await page.keyboard.press('2');
    expect(await replyCount()).toBe(0);
    await page.locator('#input').fill('');
    await page.locator('#act-files').click();
    await page.getByRole('searchbox', { name: '筛选文件' }).focus();
    await page.keyboard.press('2');
    expect(await replyCount()).toBe(0);
    await page.locator('#act-files').click();
    await expect(page.locator('#bar-status')).toBeHidden();
    await page.locator('#side-toggle').click();
    await expect(page.locator('#side-status')).toBeHidden();
    const status = page.locator('#bar-status');
    await expect(status).toBeVisible();
    await status.press('Enter');
    await expect(page.locator('#status-details')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(status).toBeFocused();
    await page.locator('#side-toggle').click();
    await page.locator('#side-status').click();
    await page.keyboard.press('2');
    expect(await replyCount()).toBe(0);
    await page.keyboard.press('Escape');
    await page.locator('#input').focus();
    await page.evaluate(() => inputEl.dispatchEvent(new KeyboardEvent('keydown', {
      key: '2', isComposing: true, bubbles: true, composed: true,
    })));
    expect(await replyCount()).toBe(0);
    // Scrolled out of the visible conversation viewport: digit hotkeys must not fire.
    await page.evaluate(() => {
      const spacer = document.createElement('div');
      spacer.id = 'test-offscreen-ask-spacer';
      spacer.style.height = '2200px';
      document.getElementById('stream').prepend(spacer);
    });
    await page.waitForTimeout(80);
    await page.evaluate(() => {
      followLatest(false);
      document.getElementById('sheet').scrollTop = 0;
    });
    await page.waitForTimeout(60);
    expect(await page.evaluate(() => {
      const sheet = document.getElementById('sheet').getBoundingClientRect();
      const card = document.querySelector('.ask--danger').getBoundingClientRect();
      return card.top > sheet.bottom;
    })).toBe(true);
    await page.locator('#input').focus();
    await page.keyboard.press('1');
    expect(await replyCount()).toBe(0);
    await page.locator('#input').fill('');
    await page.evaluate(() => {
      document.getElementById('test-offscreen-ask-spacer')?.remove();
      document.querySelector('.ask--danger')?.scrollIntoView({ block: 'center' });
    });
    await page.waitForTimeout(60);
    await page.locator('#input').focus();
    await page.keyboard.press('2');
    await expect(ask.getByRole('alert')).toContainText('答复未送出');
    await expect(ask.getByRole('button', { name: '拒绝' })).toBeEnabled();
    expect(await replyCount()).toBe(1);
    await expect(ask.getByRole('status')).toHaveCount(0);
    await page.evaluate(() => { rejectReply = false; });
    await page.keyboard.press('2');
    await expect(ask.getByRole('status')).toContainText('已回答：拒绝');
    expect(await replyCount()).toBe(2);

    await page.evaluate(() => {
      for (let index = 0; index < 4; index++) handle({ kind: 'tool_result',
        id: 'parallel-' + index, summary: '完成 ' + index, is_error: index === 3 });
      handle({ kind: 'turn_end' });
    });
    expect(await page.locator('.ask--danger').evaluate(card => {
      const results = [...document.querySelectorAll('.tool__note')].filter(note => note.textContent.startsWith('完成 '));
      return results.length === 4 && results.every(note => card.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING);
    })).toBe(true);
    const command = page.locator('.trace-group').filter({hasText:'ls -lh exports/last-week/'});
    await expect(command.locator('.tool__target')).toBeHidden();
    await expect(command.locator('summary')).toHaveText('执行记录 · 1 项');
    await expect(page.locator('.trace-group__label[data-error]')).toContainText('1 项失败');
    await command.locator('summary').click();
    await expect(command.locator('.tool__target')).toBeVisible();
    const detail = page.locator('.tool__detail').first();
    await page.locator('.tool__toggle').first().click();
    const lines = detail.locator('.tool__lines');
    expect(await lines.locator('li:visible').count()).toBe(6);
    await detail.getByRole('button', { name: '还有 7 行' }).click();
    await expect(lines.locator('li:visible')).toHaveCount(13);
    await page.evaluate(state => { handle(state); handle({ kind: 'ask', id: 8002, type: 'choice', question: '请选择', options: ['继续', '退出'] }); }, ready);
    const regular = page.locator('.ask').last();
    await expect(regular).not.toHaveAttribute('data-armed', '1');
    await expect(regular).toHaveAttribute('data-armed', '1');
    await regular.getByRole('button', { name: '退出' }).click();
    await expect(regular.getByRole('status')).toContainText('已回答：退出');

    await page.evaluate(state => {
      handle(state);
      window.delayedReply = null;
      const responded = send;
      send = (message, fail, done) => {
        if (message.op !== 'reply') return responded(message, fail, done);
        delayedReply = { fail, done };
        return true;
      };
      handle({ kind: 'ask', id: 8003, type: 'choice', question: '结束抢先', options: ['继续'] });
    }, ready);
    const stale = page.locator('.ask').last();
    await stale.getByRole('button', { name: '继续' }).click();
    await expect(stale).toHaveAttribute('data-state', 'sending');
    await page.evaluate(() => { handle({ kind: 'turn_end' }); delayedReply.fail(new Error('late')); delayedReply.done(); });
    await expect(stale).toHaveAttribute('data-state', 'ended');
    await expect(stale).toContainText('确认请求已结束');
    await expect(stale.getByRole('status')).toHaveCount(0);
    await expect(stale.getByRole('alert')).toHaveCount(0);
    await page.evaluate(state => { handle(state); handle({ ...state, cost: null }); }, ready);
    await expect(page.locator('#s-cost')).toHaveText('—');
    await expect(page.locator('#s-cost')).toHaveAttribute('title', '未提供价格');
    await page.evaluate(state => { const { cost, ...unpriced } = state; handle(state); handle(unpriced); }, ready);
    await expect(page.locator('#s-cost')).toHaveText('—');
    await page.evaluate(state => handle({ ...state, cost: 0 }), ready);
    await expect(page.locator('#s-cost')).toHaveText('¥0');

    await page.evaluate(() => {
      handle({ kind: 'cleared' });
      handle({ kind: 'turn_start', text: '图文顺序' });
      handle({ kind: 'text', delta: '前文 ![结果](out' });
    });
    await expect(page.locator('.prose')).toContainText('前文 ![结果](out');
    await page.evaluate(() => handle({ kind: 'text', delta: '.png' }));
    await expect(page.locator('.prose')).toContainText('前文 ![结果](out.png');
    await page.evaluate(() => handle({ kind: 'text', delta: ') 后文' }));
    await expect(page.locator('.prose .shot')).toHaveCount(1);
    await page.evaluate(() => handle({ kind: 'text', delta: ' ![缺图](missing.png)' }));
    const live = page.locator('.block--say .prose');
    await expect(live).toHaveText('前文 结果 后文 缺图');
    await expect(live.locator('.shot img')).toHaveCount(1);
    await expect.poll(() => live.locator('.shot img').evaluate(img => img.naturalWidth)).toBeGreaterThan(0);
    await expect(live.locator('.shot[data-failed]')).toHaveCount(1);
    const parts = async () => live.locator('p').evaluate(p => [...p.childNodes].map(node =>
      node.nodeType === Node.TEXT_NODE ? node.data : node.dataset.src));
    expect(await parts()).toEqual(['前文 ', 'out.png', ' 后文 ', 'missing.png']);
    await page.evaluate(() => handle({ kind: 'turn_end' }));
    expect(await parts()).toEqual(['前文 ', 'out.png', ' 后文 ', 'missing.png']);
    await page.evaluate(() => {
      handle({ kind: 'cleared' });
      handle({ kind: 'opened', history: [{ role: 'user', text: '图文顺序' },
        { role: 'assistant', text: '前文 ![结果](out.png) 后文 ![缺图](missing.png)' }] });
    });
    expect(await parts()).toEqual(['前文 ', 'out.png', ' 后文 ', 'missing.png']);
    await expect(live.locator('.shot img')).toHaveCount(1);

    await page.evaluate(() => {
      handle({ kind: 'cleared' });
      handle({ kind: 'opened', history: Array.from({ length: 55 }, (_, i) =>
        ({ role: i % 2 ? 'assistant' : 'user', text: '阅读位置 ' + i })) });
    });
    await page.locator('#sheet').hover();
    const beforeScroll = await page.locator('#sheet').evaluate(el => el.scrollTop);
    await page.mouse.wheel(0, -22);
    await expect.poll(() => page.locator('#sheet').evaluate(el => el.scrollTop)).toBeLessThan(beforeScroll - 2);
    await expect.poll(() => page.evaluate(() => follow)).toBe(false);
    const anchor = await page.locator('#sheet').evaluate(el => el.scrollTop);
    await page.evaluate(() => {
      handle({ kind: 'turn_start', text: '有新消息' });
      handle({ kind: 'text', delta: '继续流式输出 👩🏽‍💻' });
      handle({ kind: 'turn_end' });
    });
    await expect(page.locator('.to-end')).toBeVisible();
    await expect.poll(() => page.locator('#sheet').evaluate((el, top) => Math.abs(el.scrollTop - top), anchor)).toBeLessThanOrEqual(2);
    await page.locator('.to-end').click();
    if (await page.locator('.to-end').isVisible()) await page.locator('.to-end').click();
    await expect.poll(() => page.evaluate(() => bottomGap())).toBeLessThanOrEqual(1);

    // Independently verify that the browser cannot scroll any farther.
    expect(await page.locator('#sheet').evaluate(el => {
      const before = el.scrollTop;
      el.scrollTop = el.scrollHeight;
      return el.scrollTop - before;
    })).toBeLessThanOrEqual(1);

    // Validate the live Markdown against the ordinary rendering and measure only this local path.
    const benchmark = await page.evaluate(() => {
      const prefix = Array.from({ length: 800 }, (_, index) => `段落 ${index} **正文**\n\n`).join('');
      const deltas = ['| a | b |', '\n|---|---|\n| c | d |\n\n', '```js\n', 'const a = """',
        '\n', '// sample', '\n``', '`\n\n', '> 引用\n', '继续', '\n\n', '新段'];
      const probe = document.createElement('div');
      let combined = prefix;
      appendMarkdown(probe, prefix);
      paintInto(probe);
      const first = probe.firstElementChild;
      for (const delta of deltas) {
        combined += delta;
        appendMarkdown(probe, delta);
        paintInto(probe);
      }
      const full = document.createElement('div');
      full.innerHTML = md(combined);
      const fence = document.createElement('div');
      appendMarkdown(fence, '```js\nconst n = 1;');
      paintInto(fence);
      const copy = fence.querySelector('[data-copy]');
      for (const chunk of ['\n``', '`']) {
        appendMarkdown(fence, chunk);
        paintInto(fence);
      }
      const closedExactly = fence.querySelector('code').textContent === 'const n = 1;'
        && copy === fence.querySelector('[data-copy]');
      const exact = closedExactly && full.innerHTML === probe.innerHTML && probe.firstElementChild === first;
      const slices = Array.from({ length: 240 }, (_, i) => i % 24 === 0 ? '\n\n**新段落** ' : '文字段 ');
      let source = prefix;
      const startFull = performance.now();
      for (const delta of slices) { source += delta; md(source); }
      const fullMs = performance.now() - startFull;
      const host = document.createElement('div');
      appendMarkdown(host, prefix);
      paintInto(host);
      const startLive = performance.now();
      for (const delta of slices) { appendMarkdown(host, delta); paintInto(host); }
      return { exact, fullMs, incrementalMs: performance.now() - startLive, frames: slices.length };
    });
    expect(benchmark.exact).toBe(true);
    const display = await page.evaluate(() => ({ rendererDpr: devicePixelRatio, viewport: [innerWidth, innerHeight],
      platform: window.feiyuDesktop.platform }));
    const native = await application.evaluate(({ app, BrowserWindow, screen }) => {
      const window = BrowserWindow.getAllWindows()[0];
      const monitor = screen.getDisplayMatching(window.getBounds());
      return { electron: process.versions.electron, os: process.platform, gpu: app.getGPUFeatureStatus(),
        refreshRate: monitor.displayFrequency, displayScaleFactor: monitor.scaleFactor,
        zoomFactor: window.webContents.getZoomFactor(), bounds: window.getBounds() };
    });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].hide());
    try {
      await expect.poll(() => page.evaluate(() => streamHidden())).toBe(true);
      await page.evaluate(() => {
        handle({ kind: 'cleared' });
        handle({ kind: 'turn_start', text: '后台不播放动画' });
        handle({ kind: 'text', delta: '后台已收到 👩🏽‍💻' });
      });
      expect(await page.evaluate(() => streamFrame)).toBe(0);
    } finally {
      await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].show());
    }
    await expect(page.locator('.block--say .prose')).toHaveText('后台已收到 👩🏽‍💻');
    await page.evaluate(() => handle({ kind: 'turn_end' }));
    await expect.poll(() => page.evaluate(() => streamFrame)).toBe(0);
    const originalWindow = await application.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      const previous = { topmost: window.isAlwaysOnTop(), throttling: window.webContents.getBackgroundThrottling() };
      window.setAlwaysOnTop(true);
      window.webContents.setBackgroundThrottling(false);
      window.focus();
      return previous;
    });
    try {
      benchmark.window = await checkRenderPerformance(page);
    } finally {
      await application.evaluate(({ BrowserWindow }, previous) => {
        const window = BrowserWindow.getAllWindows()[0];
        window.setAlwaysOnTop(previous.topmost);
        window.webContents.setBackgroundThrottling(previous.throttling);
      }, originalWindow);
      await page.emulateMedia({ reducedMotion: 'reduce' });
    }
    const capture = { alwaysOnTop: true, backgroundThrottling: false };
    await writeFile('test-results/stargaze-render-benchmark.json', JSON.stringify({ ...benchmark, display, native, capture }, null, 2));
    console.log('PASS: incremental Markdown, parallel result ordering, hotkey protection, IPC failure and retry', benchmark);
  } finally {
    await page.evaluate(state => {
      send = sendBeforeTrace;
      handle({ kind: 'cleared' });
      handle(state);
      setTheme('system');
    }, ready);
    await resize(application, page, ...original);
  }
}

export async function checkRenderPerformance(page) {
  const duration = Number(process.env.FEIYU_BENCH_MS || 30_000);
  const play = milliseconds => page.evaluate(async duration => {
    const frames = [];
    const tasks = [];
    const percentiles = values => {
      const sorted = [...values].sort((a, b) => a - b);
      return Object.fromEntries([50, 95, 99].map(p => ['p' + p, sorted[Math.max(0, Math.ceil(sorted.length * p / 100) - 1)] ?? null]));
    };
    const visibleFirst = [];
    const firstPerScenario = [[], [], [], []];
    const caughtUp = [];
    const observer = new PerformanceObserver(list => tasks.push(...list.getEntries().map(task => task.duration)));
    observer.observe({ type: 'longtask' });
    const history = Array.from({ length: 800 }, (_, i) =>
      ({ role: i % 2 ? 'assistant' : 'user', text: `历史 ${i} **已经完成**` }));
    handle({ kind: 'cleared' });
    handle({ kind: 'opened', history });
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    let frame;
    let preceding = 0;
    const tick = timestamp => {
      if (preceding) frames.push(timestamp - preceding);
      preceding = timestamp;
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const until = async predicate => {
      const timeout = performance.now() + 2000;
      while (!predicate()) {
        if (performance.now() > timeout) throw Error('Renderer did not catch up: ' + JSON.stringify({
          hidden: streamHidden(), frame: streamFrame, tail: queuedText?.tail, count: queuedText?.count,
          cycle: index, receivedAt: queuedText?.receivedAt, now: performance.now(),
          focused: document.hasFocus(), recentFrames: frames.slice(-6),
        }));
        await new Promise(resolve => requestAnimationFrame(resolve));
      }
    };
    const began = performance.now();
    let incoming = 0;
    let exact = true;
    let completeGraphemes = true;
    const cases = [
      ['中', '文 ', 'e', '\u0301 ', '\ud83d', '\udc69', '🏽', '\u200d', '💻 ', '🇨', '🇳'],
      ['短包 ', '和网络抖动 ', '仍然完整。\n\n', '前文 ![结果](out', '.png) 后文'],
      ['段落 ' + '字'.repeat(2048), '尾部 ', '字'.repeat(8192)],
      ['| a | b |', '\n|---|---|\n', '| c | d |\n\n', '```js\n', 'const n = 1;\n'.repeat(260), '``', '`\n'],
    ];
    let index = 0;
    try {
      while (performance.now() - began < duration) {
        handle({ kind: 'turn_start', text: '复验流式正文' });
        const parts = cases[index % cases.length];
        if (index % 4 === 1) {
          handle({ kind: 'thinking', delta: '先读取结果', size: 5 });
          handle({ kind: 'tool_start', id: 'bench', name: 'read_file', target: 'out.png' });
          handle({ kind: 'tool_result', id: 'bench', summary: '已读取' });
        }
        let sentAt = performance.now();
        handle({ kind: 'text', delta: parts[0] });
        const host = document.querySelector('.block__body[data-live] .prose');
        const first = await new Promise((resolve, reject) => {
          const mutations = new MutationObserver(() => {
            if (!host.textContent) return;
            mutations.disconnect();
            clearTimeout(timeout);
            resolve(performance.now() - sentAt);
          });
          const timeout = setTimeout(() => { mutations.disconnect(); reject(Error("No first DOM commit")); }, 2000);
          mutations.observe(host, { childList: true, characterData: true, subtree: true });
        });
        visibleFirst.push(first);
        firstPerScenario[index % cases.length].push(first);
        for (let i = 1; i < parts.length; i++) {
          await sleep(index % 2 ? [4, 12, 41, 80][i % 4] : 24);
          completeGraphemes &&= host.textContent.isWellFormed();
          sentAt = performance.now();
          handle({ kind: 'text', delta: parts[i] });
          if (i === 1 && index % 4 === 2) {
            sheetEl.dispatchEvent(new WheelEvent('wheel', { deltaY: -20 }));
            inputEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
            $('act-files').click();
          }
        }
        await until(() => !queuedText);
        caughtUp.push(performance.now() - sentAt);
        handle({ kind: 'turn_end' });
        const reference = document.createElement('div');
        reference.innerHTML = md(parts.join(''));
        const expectedText = reference.textContent;
        const actualText = host.textContent;
        if (lastSaid !== parts.join('') || expectedText !== actualText) {
          exact = false;
          let at = 0;
          while (at < Math.min(expectedText.length, actualText.length) && expectedText[at] === actualText[at]) at++;
          throw Error('Markdown replay diverged: ' + JSON.stringify({
            cycle: index, scenario: index % cases.length, raw: lastSaid === parts.join(''),
            expectedLength: expectedText.length, actualLength: actualText.length,
            at, expected: expectedText.slice(Math.max(0, at - 20), at + 40),
            actual: actualText.slice(Math.max(0, at - 20), at + 40),
          }));
        }
        incoming += parts.join('').length;
        if (index % 4 === 2) {
          $('act-files').click();
          followLatest(true);
        }
        ++index;
      }
    } finally {
      cancelAnimationFrame(frame);
      observer.disconnect();
      handle({ kind: 'cleared' });
    }
    return { exact, completeGraphemes, durationMs: performance.now() - began, cycles: index, receivedCodeUnits: incoming,
      rafSamples: frames.length, rafIntervalMs: percentiles(frames),
      overTwo60HzFrames: frames.filter(ms => ms > 1000 / 30 + 1).length / frames.length,
      firstDomCommitMs: percentiles(visibleFirst), firstPerScenario: firstPerScenario.map(percentiles), caughtUpMs: percentiles(caughtUp),
      longTasksMs: tasks, lastQueueEmpty: !queuedText };
  }, milliseconds);
  await play(900);
  const samples = [];
  for (let pass = 0; pass < 5; pass++) samples.push(await play(duration));
  for (const sample of samples) {
    expect(sample.exact).toBe(true);
    expect(sample.completeGraphemes).toBe(true);
    expect(sample.lastQueueEmpty).toBe(true);
  }
  return samples;
}

// The model's SSE is deterministic. All file reads, edits, consent,
// verification, history, workspace switching and evidence are real.
import { expect } from '@playwright/test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export function codingTurn(turn) {
  if (turn === 1) return {calls:[['code_map', {query:'totalMinutes'}]]};
  if (turn === 2) return {calls:[
    ['read_file', {path:'src/duration.mjs'}],
    ['read_file', {path:'tests/duration.test.mjs'}],
  ]};
  if (turn === 3) return {text:'求和前的 `slice(1)` 跳过了第一段时间。我会移除这一步，再运行现有测试。',
    calls:[['edit_file', {path:'src/duration.mjs', old_str:'slots.slice(1).reduce', new_str:'slots.reduce'}]]};
  return {text:'已修复 `totalMinutes`。现在 `[15, 30, 45]` 的合计为 **90 分钟**，空数组仍返回 0。'};
}

export async function checkTask({ page, tmp, shot, fixture }) {
  const empty = path.join(tmp, '新项目');
  const project = path.join(tmp, 'Timetable');
  const file = path.join(project, 'src/duration.mjs');
  for (const dir of [empty, path.dirname(file), path.join(project, 'tests')])
    await fs.mkdir(dir, {recursive:true});
  await fs.writeFile(file, 'export function totalMinutes(slots) {\n  return slots.slice(1).reduce((sum, value) => sum + value, 0);\n}\n');
  await fs.writeFile(path.join(project, 'tests/duration.test.mjs'),
    "import { totalMinutes } from '../src/duration.mjs';\nimport assert from 'node:assert/strict';\n" +
    "assert.equal(totalMinutes([15,30,45]), 90);\nassert.equal(totalMinutes([]), 0);\n");
  await fs.writeFile(path.join(project, 'AGENTS.md'), 'verify: node tests/duration.test.mjs\n');
  const work = async dir => {
    await page.evaluate(dir => goDesk(dir), dir);
    await expect(page.locator('#desk-path')).toHaveAttribute('title', await fs.realpath(dir));
  };
  await work(empty);
  await expect(page.locator('#model')).toHaveText('连接模型');
  await expect(page.locator('body')).toHaveAttribute('data-stage', 'prompt');
  await shot('empty');
  // An unrelated metered API must not have been auto-selected after removal.
  await page.locator('#model').click();
  await page.locator('#model-options [role=option]').filter({hasText:'本地模型'}).click();
  await expect(page.locator('#model')).toHaveText('本地模型');
  await work(project);
  const trust = page.locator('.ask').filter({ hasText: '自动校验会在沙箱外执行' });
  await trust.getByRole('button', {name:'启用',exact:true}).click();
  await expect(trust).toHaveAttribute('data-state','answered');
  await page.keyboard.press('Control+n');
  await expect(page.locator('body')).toHaveAttribute('data-stage', 'prompt');
  await expect(page.locator('#model')).toHaveText('本地模型');
  const input = page.locator('#input');
  await input.fill('日程时长少算了第一项。修复 totalMinutes，确认空日程仍返回 0。');
  await input.press('Control+p');
  const finder = page.getByRole('combobox', { name:'文件、函数或关键词' });
  await finder.fill('tests/duration.test.mjs');
  await expect(page.locator('#candidate-0 small')).toHaveText('tests/duration.test.mjs');
  await finder.press('Enter');
  await page.locator('.preview-text code').evaluate(node => {
    const text = node.firstChild;
    window.getSelection().setBaseAndExtent(text, text.textContent.indexOf('assert.equal'), text, text.length);
  });
  await page.getByRole('button', {name:'引用 3–4 行'}).click();
  await expect(input).toHaveValue(/@tests\/duration.test.mjs:3-4 /);
  await page.getByRole('button', { name: '收起文件面板' }).click();
  await input.press('Enter');
  const approval = page.locator('.ask').filter({hasText:'src/duration.mjs'});
  await expect(approval).toBeVisible({timeout:25000});
  expect(await fs.readFile(file, 'utf8')).toContain('slice(1)');
  await shot('approval');
  await approval.getByRole('button', {name:'同意一次', exact:true}).click();
  const gate = page.locator('.ask[data-state="pending"]').filter({hasText:'node tests/duration.test.mjs'});
  for (const stage of ['before','after']) {
    await expect(gate).toBeVisible({timeout:12000});
    const contents = await fs.readFile(file, 'utf8');
    expect(contents.includes('slice(1)')).toBe(stage === 'before');
    await gate.getByRole('button', {name:'同意一次',exact:true}).click();
  }
  await expect(page.locator('.activity-link')).toContainText('写入 1 个文件', {timeout:30000});
  await expect(page.locator('.activity-link')).toBeEnabled();
  expect(await fs.readFile(file, 'utf8')).not.toContain('slice(1)');
  execFileSync('node', ['tests/duration.test.mjs'], { cwd: project });
  expect(fixture.requests).toHaveLength(4);
  const prompt = fixture.requests[0].messages.find(m => m.role === 'user').content;
  expect(prompt).toContain('3\tassert.equal(totalMinutes([15,30,45]), 90);');
  expect(prompt).toContain('4\tassert.equal(totalMinutes([]), 0);');
  expect(prompt).not.toContain('node:assert/strict');
  expect(fixture.requests[1].messages.find(m => m.role === 'tool')?.content).toContain('src/duration.mjs:1');
  expect(fixture.requests[2].messages.filter(m => m.role === 'tool')).toHaveLength(3);
  await expect(page.locator('.activity-link')).toContainText('上次校验通过');
  await expect(page.locator('.tool').filter({hasText:'已修改'})).toHaveCount(1);
  await expect(page.locator('.tool__pending')).toHaveCount(0);
  await expect(page.locator('.note').filter({hasText:'验证已失效'})).toHaveCount(1);
  // The diff was already shown before consent. It is kept with that
  // permission in the transcript rather than inferred from the current file.
  await expect(approval.locator('.ask__diff')).toBeHidden();
  await approval.locator('summary').click();
  await expect(approval.locator('.ask__diff li[data-kind="-"]')).toContainText('slice(1)');
  await expect(approval.locator('.ask__diff li[data-kind="+"]')).toContainText('slots.reduce');
  await shot('task');
  await page.locator('.activity-link').click();
  await expect(page.locator('.activity-row.written')).toContainText('src/duration.mjs');
  const change = page.getByRole('region', { name:'写入时的代码对比' });
  await expect(change.locator('[data-kind="-"] code')).toContainText('slots.slice(1)');
  await expect(change.locator('[data-kind="+"] code')).toContainText('slots.reduce');
  await shot('changes');
  await page.getByRole('button', { name:/^校验\s*\d/ }).click();
  await expect(page.locator('.activity-panel footer')).toContainText('校验通过');
  await shot('checks');
  await page.keyboard.press('Escape');
  const target = page.locator('.tool .tool__target').filter({hasText:'src/duration.mjs'}).last();
  await expect(target).toBeHidden();
  await page.locator('.trace-group').filter({hasText:'src/duration.mjs'}).last().locator('summary').click();
  await target.click();
  await expect(page.locator('.preview-text code')).toContainText('slots.reduce');
  await shot('task-with-file');
  await page.getByRole('button', { name: '收起文件面板' }).click();
  await work(empty);
  await expect(page.locator('#desk-path')).toHaveText('新项目');
  await expect(page.locator('body')).toHaveAttribute('data-stage', 'prompt');
  await expect(page.locator('.activity-link')).toHaveCount(0);
  await work(project);
  await page.locator('#input').fill('/sessions');
  await page.locator('#palette [role=option]').filter({ hasText: '/sessions' }).first().click();
  await page.locator('[data-icard-key="sessions"] .icard__choice').filter({hasText:/日程时长/}).first().click();
  // The durable ledger deliberately treats a restored pass as historical.
  await expect(page.locator('.activity-link')).toContainText('结果已失效');
  for (const answer of ['拒绝', '同意一次']) {
    await page.locator('.activity-link').click();
    await page.getByRole('button', { name:/^校验\s*\d/ }).click();
    await page.getByRole('button', {name:'重新运行校验'}).click();
    await expect(gate).toContainText('确认重新运行校验');
    await expect(gate.locator('button')).toHaveCount(2);
    await gate.getByRole('button', {name:answer, exact:true}).click();
    await expect(page.locator('.activity-link')).toBeEnabled();
    if (answer === '拒绝') await expect(page.locator('#stream')).toContainText('未同意本次校验');
  }
  await expect(page.locator('.activity-link')).toContainText('上次校验通过');
  expect(fixture.requests).toHaveLength(4);
  await fs.appendFile(file, '// change outside Biscuit\n');
  await page.locator('.activity-link').click();
  await expect(page.locator('.activity-panel footer')).toContainText('结果已失效');
  await expect(page.locator('.change-code')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.locator('.activity-link')).toContainText('结果已失效');
  console.log('PASS empty project, real navigation, read/edit approval, before/after verification, restore, external invalidation');
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  boundaries,
  readShared,
  splitRequirements,
  suggestions,
  SAMPLE,
  coordinates,
} from '../renderer/delivery-draft.mjs';
import { ReportWriter } from '../electron/reports.mjs';

test('draft lists ambiguous items for human review and retains numeric types', () => {
  const items = splitRequirements(SAMPLE, 'src/schedule.py#minutes');
  assert.deepEqual(
    items.map((x) => x.kind),
    ['example', 'example', 'manual'],
  );
  assert.equal(items[0].args, '[[30,60]]');
  assert.equal(items[0].expected, '90');
  assert.equal(items[0].symbol, 'minutes');
  assert.equal(items[1].goal, 'keep');
  assert.equal(items[1].args, '[[]]');
  const cases = splitRequirements('30 + 60 = 90；不应返回 0。["A;B。C", 3] → true\n人工核对');
  assert.equal(cases.length, 4);
  assert.equal(cases[0].args, '[30,60]');
  assert.equal(cases[1].kind, 'manual');
  assert.equal(cases[2].expected, 'true');
  assert.equal(cases[2].args, '["A;B。C", 3]');
  assert.equal(cases[3].kind, 'manual');
  assert.equal(splitRequirements('[1] → NaN')[0].kind, 'manual');
  assert.equal(splitRequirements('[1] → 9007199254740993')[0].expected, '9007199254740993');
  assert.deepEqual(coordinates('src/#1.js#go'), { path: 'src/#1.js', symbol: 'go' });
  assert.throws(() => splitRequirements('line\n'.repeat(21)));
  assert.throws(() => splitRequirements('x'.repeat(210)));
  assert.throws(() => splitRequirements('；\n'));
});

test('compound customer requests retain independent conditions and ambiguous text', () => {
  const items = splitRequirements('两场分别为 30 和 60 分钟的活动合计 90 分钟，空列表应返回 0，跨时区由人工核对。');
  assert.deepEqual(
    items.map((item) => [item.kind, item.args, item.expected]),
    [
      ['example', '[[30,60]]', '90'],
      ['example', '[[]]', '0'],
      ['manual', '', ''],
    ],
  );
  assert.equal(items[2].title, '跨时区由人工核对');
  assert.equal(splitRequirements('空列表返回 0，保持原行为')[0].title, '空列表返回 0，保持原行为');
  assert.equal(splitRequirements('空列表返回 0，验证修复')[0].goal, 'fix');
  assert.equal(splitRequirements('[[3,4]] -> [3,4], [1] -> {"a":"，。;"}').length, 2);
  assert.equal(splitRequirements('“例外。跳过；”由人工确认').length, 1);
  for (const row of [
    '10 + 20 + 30 = 60',
    '13.5 + 2 = 15',
    '-4 + 6 = 2',
    '空数组应返回0且保留时区',
    '日期正确，空数组返回 0',
    '跨天另算，30 + 60 = 90',
    '不得漏掉首项',
  ]) {
    assert.equal(splitRequirements(row)[0].kind, 'manual', row);
  }
});

test('boundary suggestions change only inputs and never invent success criteria', () => {
  const items = splitRequirements(SAMPLE, 'duration.mjs#total');
  const extra = boundaries(items, items[0]);
  assert.deepEqual(
    extra.map((x) => x.args),
    ['[[30]]', '[[60,30]]'],
  );
  assert.ok(extra.every((x) => x.expected === '' && x.goal === '' && x.symbol === 'total' && !('source' in x)));
  assert.deepEqual(
    boundaries([...items, ...extra], items[0]).map((x) => x.args),
    ['[[30,30]]'],
  );
  const from = (args) => {
    const row = { ...items[0], args };
    return boundaries([row], row).map((x) => x.args);
  };
  assert.deepEqual(from('[1]'), ['[0]', '[2]']);
  assert.deepEqual(from('["a"]'), ['[""]', '[" "]']);
  for (const input of ['[1,2]', '[[9007199254740993,0]]', '[null]', '[{}]', '[x]', '[[1.5]]']) {
    assert.deepEqual(from(input), []);
  }
  assert.deepEqual(boundaries(items, items[2]), []);
});

test('greedy import suggestions prefer relevant suites with little overlap', () => {
  const setup = {
    after: { commit: 'head' },
    changed: ['changed.py', 'extra.py'],
    relations: [
      { path: 'tests/test_6.py', bytes: 128, reaches: [['changed.py', 1]] },
      { path: 'tests/test_2.py', bytes: 128, reaches: [['other.py', 1]] },
      { path: 'tests/test_4.py', bytes: 128, reaches: [['extra.py', 2]] },
      {
        path: 'tests/test_1.py',
        bytes: 128,
        reaches: [
          ['changed.py', 1],
          ['explicit.py', 1],
        ],
      },
      { path: 'tests/test_3.py', bytes: 800000, reaches: [['extra.py', 1]] },
    ],
  };
  const draft = { base: 'head', setup, criteria: [{ kind: 'example', path: 'explicit.py' }] };
  assert.deepEqual(
    suggestions(draft).map((i) => i.path),
    ['tests/test_1.py', 'tests/test_4.py'],
  );
  assert.equal(suggestions({ ...draft, base: 'old' }).length, 1);
  draft.criteria.push({ kind: 'suite', path: 'tests/test_1.py' });
  assert.deepEqual(
    suggestions(draft).map((i) => i.path),
    ['tests/test_4.py'],
  );
});

test('shared criteria carry original requirements and pins, never evidence or source bytes', () => {
  const plan = {
    format: 'biscuit.delivery/1',
    title: 'A',
    base: '1'.repeat(40),
    original: ['original', 'uncovered'],
    criteria: [
      {
        kind: 'suite',
        title: 'A',
        goal: 'fix',
        source: 0,
        path: 'test_app.py',
        pin: 'f'.repeat(64),
        raw: 'private',
      },
    ],
    pins: { 'test_app.py': 'secret source' },
    run: { actual: 99 },
  };
  const serialized = JSON.stringify(plan);
  const data = readShared(serialized);
  assert.doesNotMatch(JSON.stringify(data), /secret|private|actual/);
  assert.equal(data.criteria[0].pin, 'f'.repeat(64));
  assert.equal(data.criteria[0].source, 0);
  assert.equal(data.original.length, 2);
  assert.throws(() => readShared(serialized.replace('suite', 'command')));
  assert.throws(() => readShared(serialized.replace('f'.repeat(64), 'forged')));
  assert.throws(() => readShared(serialized.replace('1'.repeat(40), 'HEAD;echo BAD')));
  assert.throws(() => readShared(null));
});

const contents = '<!doctype html><html lang="zh-CN">审阅</html>';
const hash = (value) => createHash('sha256').update(value).digest('hex');
const payload = { html: contents, sha: hash(contents) };
const fields = {
  id: 'a'.repeat(32),
  run: 'b'.repeat(32),
  evidence: 'c'.repeat(64),
  sha: payload.sha,
  options: { titles: true, hidden: 'ignore' },
  path: '/untrusted',
  html: 'arbitrary bytes',
};

async function scenario(t) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'biscuit-save-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const target = path.join(tmp, 'review.html');
  const writer = new ReportWriter();
  let reply = payload;
  const input = {
    args: fields,
    current: () => true,
    choose: async () => target,
    send: async (data) => {
      const event = JSON.parse(data);
      assert.equal(event.action, 'report');
      assert.equal(event.op, 'delivery');
      assert.equal(event.run, fields.run);
      assert.deepEqual(event.options, { titles: true, examples: false, targets: false });
      assert.ok(!event.html && !event.path);
      assert.equal(writer.receive({ ticket: 'another', kind: 'delivery', data: payload }), false);
      writer.receive({ ticket: event.ticket, kind: 'delivery', action: 'report', data: reply });
    },
  };
  return {
    target,
    writer,
    input,
    change: (data) => {
      reply = data;
    },
  };
}

test('save uses the trusted file chooser and a new report from the current backend', async (t) => {
  const { target, writer, input } = await scenario(t);
  const result = await writer.save(input);
  assert.equal(result.path, target);
  assert.equal(await readFile(target, 'utf8'), contents);
  await assert.rejects(writer.save(input), /已存在/);
  assert.equal(await readFile(target, 'utf8'), contents);
});

test('cancellation, project switch, stale hash and malicious renderer do not create files', async (t) => {
  const { target, writer, input, change } = await scenario(t);
  assert.deepEqual(await writer.save({ ...input, choose: async () => null }), { canceled: true });
  await assert.rejects(writer.save({ ...input, current: () => false }), /切换/);
  await assert.rejects(writer.save({ ...input, args: { ...fields, run: '../path' } }), /标识/);
  await assert.rejects(writer.save({ ...input, choose: async () => target + '.txt' }), /html/);
  change({ ...payload, html: 'changed', sha: hash('changed') });
  await assert.rejects(writer.save(input), /内容已变化/);
  change({ ...payload, html: 'changed' });
  await assert.rejects(writer.save(input), /内容已变化/);
  await assert.rejects(readFile(target), { code: 'ENOENT' });
});

test('never follows a symlink to replace an existing file', { skip: process.platform === 'win32' }, async (t) => {
  const { target, writer, input } = await scenario(t);
  const outside = target + '.txt';
  await writeFile(outside, 'keep');
  await symlink(outside, target);
  await assert.rejects(writer.save(input), /已存在/);
  assert.equal(await readFile(outside, 'utf8'), 'keep');
});

test('standard files are regenerated by the backend, with a separate type and digest', async (t) => {
  const { writer, input, target } = await scenario(t);
  const json = '{"format":"biscuit.delivery/1"}\n';
  const args = { format: 'standard', id: fields.id, version: 'e'.repeat(64), sha: hash(json), json: 'not used' };
  const request = {
    ...input,
    args,
    choose: async (name, ext) => {
      assert.equal(ext, 'json');
      assert.match(name, /^biscuit-standard-.*\.json$/);
      return target + '.json';
    },
    send: async (line) => {
      const event = JSON.parse(line);
      assert.equal(event.action, 'standard');
      assert.equal(event.version, args.version);
      assert.ok(!event.json && !event.html && !event.options);
      writer.receive({
        kind: 'delivery',
        action: 'standard',
        ticket: event.ticket,
        data: { json, sha: hash(json) },
      });
    },
  };
  await assert.rejects(writer.save({ ...request, choose: async () => target }), /json/);
  await writer.save(request);
  assert.equal(await readFile(target + '.json', 'utf8'), json);
});

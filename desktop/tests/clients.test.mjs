import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ClientSessions, resolveClient, clientEnvironment } from '../electron/clients.mjs';

test('subscription terminals isolate ambient keys by default and opt in only per provider', () => {
  const env = { PATH: '/tools', LANG: 'zh_CN.UTF-8', OPENAI_API_KEY: 'test-openai',
    ANTHROPIC_API_KEY: 'test-claude', anthropic_base_url: 'https://example.invalid',
    GH_TOKEN: 'test-gh', GOOGLE_API_KEY: 'test-google', MISTRAL_API_KEY: 'test-vibe' };
  const clean = { PATH: env.PATH, LANG: env.LANG, TERM: 'xterm-256color' };
  for (const id of ['claude', 'codex', 'copilot', 'agy', 'vibe']) {
    for (const value of [undefined, false, 'true', 1]) assert.deepEqual(clientEnvironment(id, value, env), clean);
  }
  assert.deepEqual(clientEnvironment('claude', true, env), { ...clean,
    ANTHROPIC_API_KEY: 'test-claude', anthropic_base_url: 'https://example.invalid' });
  assert.deepEqual(clientEnvironment('copilot', true, env), { ...clean, GH_TOKEN: 'test-gh' });
  assert.deepEqual(clientEnvironment('codex', true, env), { ...clean, OPENAI_API_KEY: 'test-openai' });
  assert.throws(() => clientEnvironment('unknown', true, env), /未知客户端/);
  assert.equal(env.OPENAI_API_KEY, 'test-openai');
});

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'biscuit-clients-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const bin = path.join(root, 'bin');
  const workspace = path.join(root, 'work');
  fs.mkdirSync(bin); fs.mkdirSync(workspace);
  const file = name => name + (process.platform === 'win32' ? '.exe' : '');
  const fake = path.join(workspace, file('claude'));
  const real = path.join(bin, file('claude'));
  for (const entry of [fake, real]) fs.writeFileSync(entry, '', {mode: 0o700});
  return {bin, workspace, real, root};
}

test('client detection ignores relative paths, workspace shims and arbitrary commands', t => {
  const {bin, workspace, real, root} = fixture(t);
  const env = {PATH: ['.', workspace, bin].join(path.delimiter)};
  assert.deepEqual(resolveClient('claude', workspace, env, root), { file: real, args: [] });
  assert.equal(resolveClient('copilot', workspace, env, root), null);
  for (const id of ['foo', 'bash', '../claude', 'claude --help', '__proto__'])
    assert.throws(() => resolveClient(id, workspace, env, root), /未知客户端/);
});

test('official client stays interactive and independent across hide, restart and project switch', t => {
  const {bin, workspace, real} = fixture(t);
  const original = process.env.PATH;
  process.env.PATH = bin;
  t.after(() => { process.env.PATH = original; });
  const children = [], events = [];
  const sessions = new ClientSessions((file, args, options) => {
    assert.equal(file, real);
    assert.deepEqual(args, []);
    assert.equal(options.cwd, workspace);
    const child = { onData(cb) { this.data = cb; }, onExit(cb) { this.exit = cb; },
      write(data) { this.written = data; }, kill() { this.killed = true; } };
    children.push(child); return child;
  }, e => events.push(e));
  sessions.start('claude', workspace, {});
  sessions.start('claude', workspace, {});
  assert.equal(children.length, 1);
  sessions.write('claude', 'x');
  assert.equal(children[0].written, 'x');
  children[0].data('hello');
  sessions.close();
  assert.ok(children[0].killed);
  sessions.start('claude', workspace, {});
  children[0].exit({exitCode: 1});
  children[0].data('stale');
  children[1].exit({exitCode: 0});
  assert.deepEqual(events, [{id: 'claude', data: 'hello'}, {id: 'claude', exitCode: 0, ended: true}]);
  assert.throws(() => sessions.write('claude', 'x'));
});

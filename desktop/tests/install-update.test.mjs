import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { installTarget, downloadPackage, installPackage } from '../electron/install-update.mjs';

const data = Buffer.from('new package');
const digest = 'sha256:' + createHash('sha256').update(data).digest('hex');
const mirror = 'https://mirror.example/desktop-v1.0.0/package';
const official = 'https://github.com/example/biscuit/releases/download/desktop-v1.0.0/package';
const release = { size: data.length, digest, downloadUrl: official, downloadUrls: [mirror, official] };
async function temp(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'biscuit-update-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}
test('release bytes must match both digest and length before installation', async (t) => {
  const dir = await temp(t);
  for (const [label, size, hash] of [
    ['wrong', data.length, 'sha256:' + '0'.repeat(64)],
    ['long', 1, digest],
    ['short', data.length + 1, digest],
  ]) {
    await assert.rejects(
      downloadPackage(
        { size, digest: hash },
        path.join(dir, label),
        async () => new Response(data),
        () => {},
      ),
    );
  }
  const progress = [];
  await downloadPackage(
    { size: data.length, digest },
    path.join(dir, 'good'),
    async () => new Response(data),
    (n) => progress.push(n),
  );
  assert.deepEqual(progress, [99]);
});

test('verified primary mirror completes without contacting GitHub', async t => {
  const dir = await temp(t);
  const file = path.join(dir, 'verified');
  const calls = [];
  await downloadPackage(release, file, async (url, options) => {
    calls.push(url);
    assert.equal(options.credentials, 'omit');
    return new Response(data);
  }, () => {});
  assert.deepEqual(calls, [mirror]);
  assert.deepEqual(await fs.readFile(file), data);
  assert.deepEqual(await fs.readdir(dir), ['verified']);
});

test('a primary mirror connection timeout or stalled body falls back to GitHub', async t => {
  const dir = await temp(t);
  for (const stalls of ['connect', 'body']) {
    const file = path.join(dir, stalls);
    const calls = [];
    await downloadPackage(release, file, async (url, { signal }) => {
      calls.push(url);
      if (url === official) return new Response(data);
      if (stalls === 'body') return new Response(new ReadableStream({
        start(controller) { controller.enqueue(data.subarray(0, 1)); },
      }));
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }, () => {}, { connectMs: 20, idleMs: 100 });
    assert.deepEqual(calls, [mirror, official]);
    assert.deepEqual(await fs.readFile(file), data);
  }
});

test('mirror bytes with the wrong SHA256 cannot be installed', async t => {
  const dir = await temp(t);
  const file = path.join(dir, 'verified');
  const bad = Buffer.alloc(data.length, 1);
  const calls = [];
  await assert.rejects(downloadPackage(release, file, async url => {
    calls.push(url);
    return url === mirror ? new Response(bad) : new Response(null, { status: 503 });
  }, () => {}), /SHA256/);
  assert.deepEqual(calls, [mirror, official]);
  assert.deepEqual(await fs.readdir(dir), []);
  await downloadPackage(release, file, async url => new Response(url === mirror ? bad : data), () => {});
  assert.deepEqual(await fs.readFile(file), data);
});

test(
  'AppImage preserves a shortcut target and restores the old file if launching fails',
  { skip: process.platform === 'win32' },
  async (t) => {
    const dir = await temp(t),
      original = path.join(dir, 'Biscuit 0.1.AppImage'),
      file = path.join(dir, 'next');
    await fs.writeFile(original, 'old');
    await fs.writeFile(file, data);
    const link = path.join(dir, 'shortcut');
    await fs.symlink(original, link);
    const args = ['-w', 'a folder'];
    const target = { kind: 'appimage', file: link };
    await assert.rejects(
      installPackage(target, file, digest, '', args, async () => {
        throw Error('launch failed');
      }),
    );
    assert.equal(await fs.readFile(link, 'utf8'), 'old');
    await installPackage(target, file, digest, '', args, async (exe, argv) => {
      assert.equal(exe, original);
      assert.deepEqual(argv, args);
      assert.deepEqual(await fs.readFile(exe), data);
    });
    assert.deepEqual(await fs.readFile(link), data);
    await fs.writeFile(file, 'tampered');
    await assert.rejects(installPackage(target, file, digest, '', args), /改变/);
  },
);
test('unmanaged Linux builds never overwrite an unrelated image', () => {
  const config = {
    packaged: true,
    platform: 'linux',
    executable: '/tmp/build/feiyu-desktop',
    current: '1.0.0',
    env: { APPIMAGE: '/home/user/other.AppImage', APPDIR: '/tmp/another-app' },
    home: '/home/user',
  };
  assert.equal(installTarget(config), null);
  assert.equal(
    installTarget({ ...config, executable: '/opt/Biscuit/feiyu-desktop', env: {} }).kind,
    'deb',
  );
  if (process.platform !== 'win32')
    assert.equal(
      installTarget({
        ...config,
        executable: '/home/user/.local/share/feiyu-desktop/app-1.0.0/feiyu-desktop',
        env: {},
      }).kind,
      'extracted',
    );
});

test('restart executes the replacement at the existing path', { skip: process.platform !== 'linux' }, async t => {
  const dir = await temp(t);
  const original = path.join(dir, 'Biscuit.AppImage');
  const downloaded = path.join(dir, 'package');
  const marker = path.join(dir, 'workspace starting');
  const script = Buffer.from('#!/bin/sh\nprintf "%s" "new version" > "$1"\n');
  await fs.writeFile(original, 'old version');
  await fs.writeFile(downloaded, script);
  const sha = 'sha256:' + createHash('sha256').update(script).digest('hex');
  await installPackage({ kind: 'appimage', file: original }, downloaded, sha, dir, [marker]);
  let launched;
  for (let attempt = 0; attempt < 100; attempt++) {
    launched = await fs.readFile(marker, 'utf8').catch(() => '');
    if (launched === 'new version') break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(launched, 'new version', 'replacement did not start');
  assert.deepEqual(await fs.readFile(original), script);
});

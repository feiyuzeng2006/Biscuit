import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createUpdateChecker, downloadPreference, manifestStatus, MIRROR_MANIFEST, releaseStatus, RELEASE_API } from '../electron/updates.mjs';
import { releaseFixture } from './update-fixture.mjs';

test('compare stable versions numerically, including major/minor boundaries', () => {
  for (const [installed, latest, expected] of [
    ['0.9.9', '0.10.0', 'available'], ['0.99.9', '1.0.0', 'available'],
    ['1.0.0', '0.99.9', 'current'], ['0.88.0', '0.88.0', 'current'],
    ['0.88.2', '0.88.3', 'available'], ['0.88.2', '0.88.1', 'current'],
  ]) assert.equal(releaseStatus(installed, releaseFixture(latest), 'linux', 'x64').status, expected);
});

test('only stable desktop tags count; malformed responses fail closed', () => {
  for (const patch of [{ tag_name: 'v1.0.0' }, { tag_name: 'desktop-v1.0.0-beta' },
    { tag_name: 'desktop-v01.0.0' }, { tag_name: 1 }, { draft: true }, { prerelease: true },
    { tag_name: 'desktop-v9007199254740992.0.0' }]) {
    assert.throws(() => releaseStatus('0.87.2', { ...releaseFixture(), ...patch }, 'linux', 'x64'));
  }
  assert.throws(() => releaseStatus('0.87.2', null, 'linux', 'x64'));
});

test('only complete, uploaded packages for this platform trigger a notice', () => {
  const release = releaseFixture();
  assert.equal(releaseStatus('0.87.2', release, 'win32', 'x64').status, 'available');
  release.assets.pop();
  assert.equal(releaseStatus('0.87.2', release, 'linux', 'x64').status, 'unavailable');
  assert.equal(releaseStatus('0.87.2', release, 'win32', 'x64').status, 'available');
  for (const [platform, arch] of [['darwin', 'x64'], ['linux', 'arm64']]) {
    assert.equal(releaseStatus('0.87.2', releaseFixture(), platform, arch).status, 'unavailable');
  }
  for (const patch of [{ state: 'new' }, { size: 0 }, { browser_download_url: 'https://example.org/installer' },
    { digest: null }, { digest: 'sha256:123' }]) {
    const invalid = releaseFixture(); Object.assign(invalid.assets[0], patch);
    assert.equal(releaseStatus('0.87.2', invalid, 'win32', 'x64').status, 'unavailable');
  }
});

test('checks official metadata and queues configured HTTPS mirrors in order before GitHub', async () => {
  const fixture = releaseFixture();
  fixture.assets[0].mirror_download_url = 'https://untrusted.example/malware.exe';
  const check = createUpdateChecker({ current: '0.87.2', platform: 'win32', arch: 'x64', manifestUrl: null,
    mirrors: 'https://mirror.example/download/, http://insecure.example https://mirror2.example/releases https://user@private.example',
    request: async url => {
      assert.equal(url, RELEASE_API);
      return { ok: true, json: async () => fixture };
    } });
  const result = await check();
  assert.equal(result.digest, fixture.assets[0].digest);
  assert.deepEqual(result.downloadUrls, [
    'https://mirror.example/download/desktop-v0.88.0/Biscuit.Setup.0.88.0.exe',
    'https://mirror2.example/releases/desktop-v0.88.0/Biscuit.Setup.0.88.0.exe',
    fixture.assets[0].browser_download_url,
  ]);
  assert.equal(releaseStatus('0.87.2', fixture, 'win32', 'x64', false, result.downloadUrl.split('/desktop-v')[0])
    .downloadUrls.length, 1);
});

test('free mirror is opt-in, preserves the official release and respects configured sources', () => {
  const args = ['0.87.2', releaseFixture(), 'linux', 'x64', false];
  const original = releaseStatus(...args);
  const manual = downloadPreference(original, true);
  assert.deepEqual(manual, releaseStatus(...args, 'gh-proxy'));
  assert.deepEqual(manual.downloadUrls, ['https://gh-proxy.com/' + original.downloadUrl, original.downloadUrl]);
  assert.deepEqual(original.downloadUrls, [original.downloadUrl]);
  assert.equal(original.digest, manual.digest);
  const configured = releaseStatus(...args, 'https://custom.example/download');
  assert.equal(downloadPreference(configured, true), configured);
  for (const disabled of [undefined, false, 'true', 1, 'https://malicious.example/'])
    assert.equal(downloadPreference(original, disabled), original);
});

test('release links are constructed locally, not accepted from remote metadata', () => {
  const result = releaseStatus('0.87.2', { ...releaseFixture(), html_url: 'https://example.org/' }, 'linux', 'x64');
  assert.equal(result.url, 'https://github.com/feiyuzeng2006/Biscuit/releases/tag/desktop-v0.88.0');
});

test('downloads the matching release asset for each installation format', () => {
  for (const [platform, linuxDeb, filename] of [
    ['linux', true, 'feiyu-desktop_0.88.0_amd64.deb'],
    ['linux', false, 'Biscuit-0.88.0.AppImage'],
    ['win32', false, 'Biscuit.Setup.0.88.0.exe'],
  ]) {
    const result = releaseStatus('0.87.2', releaseFixture(), platform, 'x64', linuxDeb);
    assert.equal(result.downloadUrl, 'https://github.com/feiyuzeng2006/Biscuit/releases/download/desktop-v0.88.0/' + filename);
  }
});

test('checks deduplicate requests, cache automatic results, and allow manual refresh', async () => {
  let clock = 0, calls = 0;
  const check = createUpdateChecker({ current: '0.87.2', platform: 'linux', arch: 'x64', now: () => clock, manifestUrl: null,
    request: async (url, options) => {
      calls++;
      assert.equal(url, RELEASE_API);
      assert.equal(options.credentials, 'omit'); assert.equal(options.redirect, 'error');
      assert.ok(options.signal instanceof AbortSignal);
      return { ok: true, json: async () => releaseFixture() };
    } });
  const first = check({ automatic: true });
  assert.equal(check(), first);
  assert.equal((await first).status, 'available'); assert.equal(calls, 1);
  clock = 31_000;
  await check({ automatic: true }); assert.equal(calls, 1);
  await check(); assert.equal(calls, 2);
  clock += 3_600_000;
  await check({ automatic: true }); assert.equal(calls, 3);
});

test('HTTP, offline, timeout, invalid JSON and synchronous failures are retryable errors', async () => {
  for (const fail of [() => ({ ok: false }), () => Promise.reject(new Error('offline')),
    () => Promise.reject(new DOMException('timeout', 'TimeoutError')),
    () => ({ ok: true, json: async () => { throw new Error('invalid JSON'); } }),
    () => { throw new Error('synchronous failure'); }]) {
    let calls = 0, clock = 0;
    const check = createUpdateChecker({ current: '0.87.2', platform: 'win32', arch: 'x64', now: () => clock, manifestUrl: null,
      request: () => ++calls === 1 ? fail() : { ok: true, json: async () => releaseFixture() } });
    assert.equal((await check()).status, 'error');
    clock = 29_000; assert.equal((await check()).status, 'error'); assert.equal(calls, 1);
    clock = 30_000; assert.equal((await check()).status, 'available'); assert.equal(calls, 2);
  }
});

test('prefers dl.feiyuz123.com manifest for fast direct updates and falls back to GitHub Releases', async () => {
  const hash = 'a'.repeat(64);
  const manifest = {
    version: '0.97.0',
    assets: [
      { filename: 'Biscuit.Setup.0.97.0.exe', size: 1234, sha256: hash },
      { filename: 'Biscuit-0.97.0.AppImage', size: 2345, sha256: hash },
      { filename: 'feiyu-desktop_0.97.0_amd64.deb', size: 3456, sha256: hash },
    ],
  };
  const seen = [];
  const check = createUpdateChecker({
    current: '0.96.0', platform: 'win32', arch: 'x64',
    request: async (url, options) => {
      seen.push(url);
      assert.equal(options.credentials, 'omit');
      assert.equal(options.redirect, 'error');
      return { ok: true, json: async () => manifest };
    },
  });
  const direct = await check();
  assert.deepEqual(seen, [MIRROR_MANIFEST]);
  assert.equal(direct.status, 'available');
  assert.equal(direct.latest, '0.97.0');
  assert.equal(direct.digest, `sha256:${hash}`);
  assert.deepEqual(direct.downloadUrls, [
    'https://dl.feiyuz123.com/v0.97.0/Biscuit.Setup.0.97.0.exe',
    'https://github.com/feiyuzeng2006/Biscuit/releases/download/desktop-v0.97.0/Biscuit.Setup.0.97.0.exe',
  ]);
  assert.throws(() => manifestStatus('0.96.0', { version: 'bad', assets: [] }, 'linux', 'x64'));
  assert.equal(manifestStatus('0.97.0', manifest, 'linux', 'x64').status, 'current');

  const fallbackSeen = [];
  const fallback = createUpdateChecker({
    current: '0.87.2', platform: 'linux', arch: 'x64',
    request: async url => {
      fallbackSeen.push(url);
      if (url === MIRROR_MANIFEST) throw new Error('mirror unreachable');
      return { ok: true, json: async () => releaseFixture() };
    },
  });
  const result = await fallback();
  assert.deepEqual(fallbackSeen, [MIRROR_MANIFEST, RELEASE_API]);
  assert.equal(result.status, 'available');
});

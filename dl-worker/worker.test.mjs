import assert from 'node:assert/strict';
import test from 'node:test';
import worker from './worker.mjs';

const fields = { etag: 'fixture', httpEtag: '"fixture"', uploaded: new Date('2026-12-30T00:00:00Z') };
const installers = ['Biscuit-0.96.0.AppImage', 'Biscuit Setup 0.96.0.exe', 'biscuit_0.96.0_amd64.deb', 'Biscuit.dmg'];
const files = new Map([...installers, 'SHA256SUMS', 'get.sh', 'manifest.json'].map(name => ['latest/' + name, '0123456789']));
files.set('v0.96.0/' + installers[0], '0123456789');

function fixture() {
  const calls = [];
  const meta = key => files.has(key) ? { ...fields, key, size: files.get(key).length } : null;
  const bucket = {
    async head(key) { calls.push(['HEAD', key]); return meta(key); },
    async get(key, options = {}) {
      calls.push(['GET', key]);
      const object = meta(key);
      if (!object) return null;
      const noneMatch = options.onlyIf instanceof Headers ? options.onlyIf.get('if-none-match') : null;
      if (noneMatch?.includes(fields.httpEtag)) return object;
      let body = files.get(key);
      const range = /^bytes=(\d*)-(\d*)$/.exec(options.range?.get('range') ?? '');
      if (range && (range[1] || range[2])) {
        const offset = range[1] ? Number(range[1]) : Math.max(body.length - Number(range[2]), 0);
        const end = range[1] && range[2] ? Math.min(Number(range[2]) + 1, body.length) : body.length;
        if (offset >= body.length || end <= offset) throw new Error('Range is not satisfiable (10039)');
        object.range = { offset, length: end - offset };
        body = body.slice(offset, end);
      }
      return { ...object, body };
    },
  };
  const request = (path, options) => worker.fetch(new Request('https://dl.feiyuz123.com' + path, options), { DOWNLOADS: bucket });
  return { calls, bucket, request };
}

test('installer attachments, text and manifest metadata, and direct versioned URLs', async () => {
  const { request, calls } = fixture();
  for (const name of installers) {
    const response = await request('/latest/' + encodeURIComponent(name));
    assert.equal(response.status, 200);
    assert.equal(await response.text(), '0123456789');
    assert.equal(response.headers.get('content-disposition'), 'attachment; filename="' + name + '"');
    assert.match(response.headers.get('content-type'), /^application\//);
    assert.equal(response.headers.get('accept-ranges'), 'bytes');
    assert.equal(response.headers.get('etag'), fields.httpEtag);
    assert.equal(response.headers.get('content-length'), '10');
  }
  for (const name of ['get.sh', 'SHA256SUMS']) {
    const response = await request('/latest/' + name);
    assert.equal(response.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.equal(response.headers.get('content-disposition'), null);
  }
  const manifest = await request('/latest/manifest.json');
  assert.equal(manifest.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(manifest.headers.get('access-control-allow-origin'), '*');
  const immutable = await request('/v0.96.0/' + installers[0]);
  assert.match(immutable.headers.get('cache-control'), /immutable/);
  assert.ok(calls.every(([method]) => method === 'GET'));
});

test('HEAD and conditional requests use ETags and do not include response bodies', async () => {
  const { request, calls } = fixture();
  const path = '/latest/' + installers[0];
  const head = await request(path, { method: 'HEAD', headers: { range: 'bytes=1-3' } });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), '10');
  assert.equal(head.headers.get('etag'), fields.httpEtag);
  assert.equal(await head.text(), '');
  assert.deepEqual(calls, [['HEAD', path.slice(1)]]);
  for (const method of ['HEAD', 'GET']) {
    const response = await request(path, { method, headers: { 'if-none-match': '"previous", W/' + fields.httpEtag } });
    assert.equal(response.status, 304);
    assert.equal(response.headers.get('etag'), fields.httpEtag);
    assert.equal(await response.text(), '');
  }
});

test('bounded, open-ended, suffix, unsatisfiable ranges, and If-Range', async () => {
  const { request } = fixture();
  const path = '/latest/' + installers[0];
  for (const [range, expected, contentRange] of [
    ['bytes=1-3', '123', 'bytes 1-3/10'], ['bytes=7-', '789', 'bytes 7-9/10'],
    ['bytes=-3', '789', 'bytes 7-9/10'], ['bytes=8-20', '89', 'bytes 8-9/10'],
  ]) {
    const response = await request(path, { headers: { range } });
    assert.equal(response.status, 206);
    assert.equal(await response.text(), expected);
    assert.equal(response.headers.get('content-range'), contentRange);
    assert.equal(response.headers.get('content-length'), String(expected.length));
  }
  const invalid = await request(path, { headers: { range: 'bytes=10-' } });
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers.get('content-range'), 'bytes */10');
  const stale = await request(path, { headers: { range: 'bytes=1-', 'if-range': '"stale"' } });
  assert.equal(stale.status, 200);
  assert.equal(await stale.text(), '0123456789');
  for (const validator of [fields.httpEtag, fields.uploaded.toUTCString()]) {
    const matching = await request(path, { headers: { range: 'bytes=1-3', 'if-range': validator } });
    assert.equal(matching.status, 206);
  }
  const changed = await request(path, { headers: { range: 'bytes=0-3', 'if-none-match': fields.httpEtag } });
  assert.equal(changed.status, 304);
});

test('invalid paths and unsupported methods never access the bucket', async () => {
  const { request, calls, bucket } = fixture();
  for (const path of ['/', '/latest/', '/vbad/file.exe', '/private/file.exe', '/latest/%2e%2e%2fsecret', '/latest/a%00.exe',
    '/latest/..hidden.exe', '/latest/a%5Cb.exe', '/latest/a%2Fb.exe', '/latest/%FF', '/latest/a%0D%0A.exe']) {
    assert.equal((await request(path)).status, 404, path);
  }
  const raw = { url: 'https://dl.feiyuz123.com/latest/../v0.96.0/' + installers[0], method: 'GET' };
  assert.equal((await worker.fetch(raw, { DOWNLOADS: bucket })).status, 404);
  const disallowed = await request('/latest/get.sh', { method: 'POST' });
  assert.equal(disallowed.status, 405);
  assert.equal(disallowed.headers.get('allow'), 'GET, HEAD');
  assert.equal(calls.length, 0);
  assert.equal((await request('/latest/unknown.exe')).status, 404);
});

test('returns 416 when a backend clamps an unsatisfiable range instead of rejecting it', async () => {
  const { request, bucket } = fixture();
  bucket.get = async () => ({
    ...fields, size: 10, range: { offset: 0, length: 10 },
    body: new ReadableStream({ start(controller) { controller.close(); } }),
  });
  const response = await request('/latest/' + installers[0], { headers: { range: 'bytes=10-' } });
  assert.equal(response.status, 416);
  assert.equal(response.headers.get('content-range'), 'bytes */10');
});

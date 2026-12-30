const version = /^v\d+\.\d+\.\d+(?:-[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)?$/;
const installerTypes = {
  exe: 'application/vnd.microsoft.portable-executable',
  appimage: 'application/octet-stream',
  deb: 'application/vnd.debian.binary-package',
  dmg: 'application/x-apple-diskimage',
};

function downloadKey(url) {
  // Check the raw path as well as the decoded segments when the runtime retains it.
  const path = /^https?:\/\/[^/?#]+([^?#]*)/.exec(url)?.[1] || '';
  let segments;
  try { segments = path.slice(1).split('/').map(decodeURIComponent); }
  catch { return null; }
  if (segments.length < 2 || (segments[0] !== 'latest' && !version.test(segments[0]))) return null;
  if (segments.some(segment => !/^[A-Za-z0-9_.() -]{1,200}$/.test(segment) ||
      segment === '.' || segment.includes('..') || segment.trim() !== segment)) return null;
  return segments.join('/');
}

function headersFor(key, object) {
  const filename = key.split('/').at(-1);
  const extension = filename.split('.').at(-1).toLowerCase();
  const type = Object.hasOwn(installerTypes, extension) ? installerTypes[extension] : null;
  const headers = new Headers({
    'accept-ranges': 'bytes',
    'access-control-allow-origin': '*',
    'access-control-expose-headers': 'ETag, Content-Range, Content-Disposition, Accept-Ranges',
    'cache-control': key.startsWith('latest/') ? 'public, max-age=60' : 'public, max-age=31536000, immutable',
    'content-length': String(object.size),
    'content-type': type || (filename === 'manifest.json' ? 'application/json; charset=utf-8' :
      ['SHA256SUMS', 'get.sh'].includes(filename) ? 'text/plain; charset=utf-8' : 'application/octet-stream'),
    etag: object.httpEtag,
    'last-modified': object.uploaded.toUTCString(),
    'x-content-type-options': 'nosniff',
  });
  if (type) headers.set('content-disposition', 'attachment; filename="' + filename + '"');
  return headers;
}

function matchesTag(value, tag) {
  return value?.split(',').some(candidate => {
    const etag = candidate.trim().replace(/^W\//, '');
    return etag === '*' || etag === tag;
  });
}

function rangeMatches(value, object) {
  if (value === object.httpEtag) return true;
  const date = Date.parse(value);
  return Number.isFinite(date) && object.uploaded.toUTCString() === new Date(date).toUTCString();
}

const empty = (status, headers = {}) => new Response(null, { status, headers });
const notFound = () => empty(404, { 'cache-control': 'no-store' });
function unsatisfiable(key, object) {
  const headers = headersFor(key, object);
  headers.set('content-range', 'bytes */' + object.size);
  headers.delete('content-length');
  headers.set('cache-control', 'no-store');
  return empty(416, headers);
}

export default {
  async fetch(request, { DOWNLOADS }) {
    if (request.method !== 'GET' && request.method !== 'HEAD') return empty(405, { allow: 'GET, HEAD' });
    const key = downloadKey(request.url);
    if (!key) return notFound();
    const noneMatch = request.headers.get('if-none-match');
    const ifRange = request.headers.get('if-range');
    const range = /^bytes=(?:(\d+)-(\d*)|-(\d+))$/i.exec(request.headers.get('range') ?? '');
    const head = request.method === 'HEAD';
    const inspect = head || (range && (ifRange || noneMatch));
    const meta = inspect ? await DOWNLOADS.head(key) : null;
    if (inspect && !meta) return notFound();
    if (meta && matchesTag(noneMatch, meta.httpEtag)) return empty(304, headersFor(key, meta));
    if (head) return empty(200, headersFor(key, meta));

    const options = {};
    if (range && (!ifRange || rangeMatches(ifRange, meta))) options.range = request.headers;
    if (meta && range && ifRange && options.range) options.onlyIf = { etagMatches: meta.etag };
    else if (noneMatch) options.onlyIf = new Headers({ 'if-none-match': noneMatch });
    let object;
    try {
      object = await DOWNLOADS.get(key, options);
    } catch (error) {
      if (!options.range || !String(error?.message).endsWith('(10039)')) throw error;
      const current = await DOWNLOADS.head(key);
      return current ? unsatisfiable(key, current) : notFound();
    }
    if (!object) return notFound();
    if (!object.body) {
      if (matchesTag(noneMatch, object.httpEtag)) return empty(304, headersFor(key, object));
      object = await DOWNLOADS.get(key);
      if (!object) return notFound();
      delete options.range;
    }
    if (options.range) {
      const [, start, end, suffix] = range;
      if (!object.size || Number(suffix) === 0 ||
          (start !== undefined && (Number(start) >= object.size || (end && Number(end) < Number(start))))) {
        await object.body.cancel().catch(() => {});
        return unsatisfiable(key, object);
      }
    }
    const headers = headersFor(key, object);
    const { offset, length } = object.range ?? {};
    if (options.range && Number.isInteger(offset) && Number.isInteger(length) && length > 0) {
      headers.set('content-range', 'bytes ' + offset + '-' + (offset + length - 1) + '/' + object.size);
      headers.set('content-length', String(length));
      return new Response(object.body, { status: 206, headers });
    }
    return new Response(object.body, { headers });
  },
};

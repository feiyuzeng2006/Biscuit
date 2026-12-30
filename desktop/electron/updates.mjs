// This repository's name-based endpoint currently redirects to its canonical ID.
export const RELEASE_API = 'https://api.github.com/repositories/1347155754/releases/latest';
export const MIRROR_MANIFEST = 'https://dl.feiyuz123.com/latest/manifest.json';
const mirrorOrigin = 'https://dl.feiyuz123.com';
const releases = 'https://github.com/feiyuzeng2006/Biscuit/releases';
const freeMirror = 'https://gh-proxy.com/' + releases + '/download';
export const SHA256 = /^sha256:[0-9a-f]{64}$/;
const HEX_SHA256 = /^[0-9a-f]{64}$/;

function downloadSources(official, tag, filename, mirrors, extra = []) {
  const urls = new Set();
  for (const base of mirrors.split(/[\s,]+/)) {
    if (!base) continue;
    try {
      const url = new URL(base === 'gh-proxy' ? freeMirror : base);
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) continue;
      urls.add(url.href.replace(/\/+$/, '') + `/${tag}/${filename}`);
    } catch { /* An invalid mirror does not prevent the official download. */ }
  }
  for (const url of extra) {
    if (typeof url === 'string' && url) urls.add(url);
  }
  urls.delete(official);
  return [...urls, official];
}

// Only installed clients can verify before installation. The renderer may
// opt in to a fixed host, never supply a URL, a size, or a hash.
export function downloadPreference(release, optIn) {
  if (optIn !== true || release.status !== 'available' || release.downloadUrls.length !== 1 ||
    !release.downloadUrl.startsWith(releases + '/download/')) return release;
  return { ...release, downloadUrls: ['https://gh-proxy.com/' + release.downloadUrl, release.downloadUrl] };
}

function version(value) {
  if (typeof value !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value)) return null;
  const parts = value.split('.').map(Number);
  return parts.every(Number.isSafeInteger) ? parts : null;
}

function platformNames(platform, latest) {
  return platform === 'win32' ? [`Biscuit.Setup.${latest}.exe`]
    : platform === 'linux' ? [`Biscuit-${latest}.AppImage`, `feiyu-desktop_${latest}_amd64.deb`] : [];
}

export function releaseStatus(current, release, platform, arch, linuxDeb = false, mirrors = '') {
  const installed = version(current);
  const latest = typeof release?.tag_name === 'string' ? release.tag_name.replace(/^desktop-v/, '') : null;
  const available = version(latest);
  if (!installed || !available || release.tag_name !== `desktop-v${latest}` ||
      release.draft !== false || release.prerelease !== false) throw new Error('Invalid release');
  const newer = available.some((part, i) => part > installed[i] && available.slice(0, i).every((n, j) => n === installed[j]));
  if (!newer) return { status: 'current', current };
  const names = platformNames(platform, latest);
  const url = `${releases}/tag/desktop-v${latest}`;
  const assets = names.map(name => {
    const official = `${releases}/download/${release.tag_name}/${name}`;
    return Array.isArray(release.assets) && release.assets.find(asset =>
      asset?.name === name && asset.state === 'uploaded' && Number.isSafeInteger(asset.size) &&
      asset.size > 0 && asset.browser_download_url === official);
  });
  const asset = assets[linuxDeb && platform === 'linux' ? 1 : 0];
  if (arch !== 'x64' || !asset || assets.some(entry => !entry) ||
      typeof asset.digest !== 'string' || !SHA256.test(asset.digest)) {
    return { status: 'unavailable', current, latest };
  }
  const downloadUrl = asset.browser_download_url;
  return { status: 'available', current, latest, url, size: asset.size, digest: asset.digest, downloadUrl,
    downloadUrls: downloadSources(downloadUrl, release.tag_name, asset.name, mirrors) };
}

export function manifestStatus(current, manifest, platform, arch, linuxDeb = false, mirrors = '') {
  const installed = version(current);
  const latest = typeof manifest?.version === 'string' ? manifest.version : null;
  const available = version(latest);
  if (!installed || !available || !Array.isArray(manifest?.assets)) throw new Error('Invalid manifest');
  const newer = available.some((part, i) => part > installed[i] && available.slice(0, i).every((n, j) => n === installed[j]));
  if (!newer) return { status: 'current', current };
  const tag = `desktop-v${latest}`;
  const names = platformNames(platform, latest);
  const url = `${releases}/tag/${tag}`;
  const assets = names.map(name => manifest.assets.find(asset =>
    asset?.filename === name && Number.isSafeInteger(asset.size) && asset.size > 0 &&
    typeof asset.sha256 === 'string' && HEX_SHA256.test(asset.sha256)));
  const asset = assets[linuxDeb && platform === 'linux' ? 1 : 0];
  if (arch !== 'x64' || !asset || assets.some(entry => !entry)) {
    return { status: 'unavailable', current, latest };
  }
  const downloadUrl = `${releases}/download/${tag}/${asset.filename}`;
  const mirrorUrl = `${mirrorOrigin}/v${latest}/${encodeURIComponent(asset.filename)}`;
  return {
    status: 'available', current, latest, url, size: asset.size, digest: `sha256:${asset.sha256}`,
    downloadUrl, downloadUrls: downloadSources(downloadUrl, tag, asset.filename, mirrors, [mirrorUrl]),
  };
}

export function createUpdateChecker({ current, platform, arch, linuxDeb = false, request = fetch, now = Date.now,
  mirrors = process.env.BISCUIT_UPDATE_MIRROR || '', manifestUrl = MIRROR_MANIFEST }) {
  let result;
  let checked = -Infinity;
  let pending;
  return function check({ automatic = false } = {}) {
    if (pending) return pending;
    const ttl = automatic && result?.status !== 'error' ? 60 * 60 * 1000 : 30 * 1000;
    if (result && now() - checked < ttl) return Promise.resolve(result);
    pending = Promise.resolve().then(async () => {
      try {
        if (manifestUrl) {
          try {
            const response = await request(manifestUrl, {
              headers: { Accept: 'application/json', 'User-Agent': 'Biscuit-Update-Check' },
              signal: AbortSignal.timeout(6000), redirect: 'error', credentials: 'omit',
            });
            if (response.ok) {
              const data = await response.json();
              if (typeof data?.version === 'string' && Array.isArray(data?.assets)) {
                result = manifestStatus(current, data, platform, arch, linuxDeb, mirrors);
                return result;
              }
            }
          } catch { /* Fall back to GitHub Releases when the mirror manifest is unavailable. */ }
        }
        const response = await request(RELEASE_API, {
          headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Biscuit-Update-Check' },
          signal: AbortSignal.timeout(10000), redirect: 'error', credentials: 'omit',
        });
        if (!response.ok) throw new Error('Release check failed');
        result = releaseStatus(current, await response.json(), platform, arch, linuxDeb, mirrors);
      } catch {
        result = { status: 'error', current, message: '暂时无法检查更新，请稍后重试' };
      } finally { checked = now(); pending = null; }
      return result;
    });
    return pending;
  };
}

import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { SHA256 } from './updates.mjs';

const exec = promisify(execFile);
export function installTarget({ packaged, platform, executable, env, current, home = os.homedir() }) {
  if (!packaged) return null;
  if (platform === 'win32')
    return existsSync(path.join(path.dirname(executable), 'Uninstall Biscuit.exe'))
      ? { kind: 'nsis' }
      : null;
  if (platform !== 'linux') return null;
  if (
    env.APPIMAGE &&
    path.isAbsolute(env.APPIMAGE) &&
    env.APPDIR &&
    path.dirname(executable) === env.APPDIR
  )
    return { kind: 'appimage', file: env.APPIMAGE };
  if (executable === '/opt/Biscuit/feiyu-desktop') return { kind: 'deb', file: executable };
  const base = path.join(env.XDG_DATA_HOME || path.join(home, '.local/share'), 'feiyu-desktop');
  if (executable === path.join(base, 'app-' + current, 'feiyu-desktop'))
    return { kind: 'extracted', file: path.join(home, '.local/bin/feiyu-desktop') };
  return null;
}

class PackageIntegrityError extends Error {}

export async function downloadPackage(release, file, request, progress, {
  connectMs = 5_000, officialConnectMs = 10_000, idleMs = 12_000, totalMs = 15 * 60_000,
} = {}) {
  if (
    typeof release.digest !== 'string' ||
    !SHA256.test(release.digest) ||
    !Number.isSafeInteger(release.size) ||
    release.size <= 0 ||
    release.size > 1024 ** 3
  )
    throw Error('安装包缺少有效的校验信息');
  const directory = await fs.mkdtemp(path.join(path.dirname(file), '.download-'));
  const partial = path.join(directory, 'package');
  let integrityError;
  try {
    const sources = release.downloadUrls ?? [release.downloadUrl];
    for (const [index, url] of sources.entries()) {
      if (index) progress(0);
      try {
        await downloadSource(release, url, partial, request, progress, {
          connectMs: url === release.downloadUrl ? officialConnectMs : connectMs, idleMs, totalMs,
        });
      } catch (error) {
        if (error instanceof PackageIntegrityError) integrityError = error;
        await fs.rm(partial, { force: true });
        continue;
      }
      await fs.link(partial, file);
      return;
    }
    throw integrityError ?? Error('下载源暂时无法连接或传输中断，请稍后重试');
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

async function downloadSource(release, url, file, request, progress, { connectMs, idleMs, totalMs }) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const connect = setTimeout(abort, connectMs);
  const total = setTimeout(abort, totalMs);
  let idle;
  const hash = createHash('sha256');
  let received = 0,
    lastPercent = -1;
  const verify = new Transform({
    transform(chunk, encoding, done) {
      idle.refresh();
      received += chunk.length;
      if (received > release.size) return done(new PackageIntegrityError('安装包大小不符，校验失败'));
      hash.update(chunk);
      const percent = Math.min(99, Math.floor((received / release.size) * 100));
      if (percent !== lastPercent) {
        lastPercent = percent;
        progress(percent);
      }
      done(null, chunk);
    },
  });
  try {
    const response = await request(url, { credentials: 'omit', signal: controller.signal });
    clearTimeout(connect);
    if (!response.ok || !response.body || (response.url && !response.url.startsWith('https://'))) {
      await response.body?.cancel();
      throw Error('下载源没有返回 HTTPS 安装包');
    }
    idle = setTimeout(abort, idleMs);
    await pipeline(
      Readable.fromWeb(response.body),
      verify,
      createWriteStream(file, { flags: 'wx', mode: 0o600 }),
      { signal: controller.signal },
    );
    if (received !== release.size || 'sha256:' + hash.digest('hex') !== release.digest)
      throw new PackageIntegrityError('安装包 SHA256 或大小校验失败，请重新下载');
  } finally {
    clearTimeout(connect);
    clearTimeout(total);
    clearTimeout(idle);
  }
}

async function launch(file, args = [], env = process.env) {
  const child = spawn(file, args, { env, detached: true, stdio: 'ignore' });
  await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('spawn', resolve);
  });
  child.unref();
}

export async function installPackage(target, file, digest, resources, args, start = launch) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  if ('sha256:' + hash.digest('hex') !== digest) throw Error('安装包已改变，请重新下载');
  if (target.kind === 'nsis') {
    await start(file, ['--updated', '/S', '--force-run']);
    return;
  }
  if (target.kind === 'deb') {
    await exec('/usr/bin/pkexec', ['/usr/bin/apt-get', '-y', '--no-remove', 'install', file]);
    await start(target.file, args);
    return;
  }
  if (target.kind === 'extracted') {
    await exec('/bin/bash', [path.join(resources, 'get.sh'), file, digest], {
      env: { ...process.env, FEIYU_NO_MODIFY_PATH: '1' },
    });
    await start(target.file, args);
    return;
  }
  if (target.kind !== 'appimage') throw Error('未知安装方式');
  // Stage on the same filesystem so the launcher always names one complete executable.
  const original = await fs.realpath(target.file);
  const dir = await fs.mkdtemp(path.join(path.dirname(original), '.biscuit-update-'));
  const backup = path.join(dir, 'previous'),
    next = path.join(dir, 'next');
  try {
    await fs.copyFile(file, next);
    await fs.chmod(next, 0o755);
    try {
      await fs.link(original, backup);
    } catch (error) {
      if (!['EPERM', 'EOPNOTSUPP', 'ENOSYS', 'EMLINK'].includes(error.code)) throw error;
      await fs.copyFile(original, backup);
    }
    await fs.rename(next, original);
    const env = { ...process.env };
    delete env.APPIMAGE;
    delete env.APPDIR;
    delete env.OWD;
    delete env.ARGV0;
    try {
      await start(original, args, env);
    } catch (error) {
      await fs.rename(backup, original);
      throw error;
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

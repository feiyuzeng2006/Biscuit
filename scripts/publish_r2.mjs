import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const bucket = 'biscuit-downloads';
const semver = /\d+\.\d+\.\d+(?:-[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)?/;
const installer = /\.(exe|appimage|deb|dmg)$/i;

function command(name, args, cwd = root) {
  const outcome = spawnSync(name, args, { cwd, stdio: 'inherit' });
  if (outcome.error) throw outcome.error;
  if (outcome.status !== 0) throw new Error(name + ' failed (' + (outcome.status ?? outcome.signal) + ')');
}

async function installersIn(directory, recursive) {
  const entries = await readdir(directory, { withFileTypes: true, recursive });
  return entries.filter(entry => entry.isFile() && installer.test(entry.name))
    .map(entry => join(entry.parentPath, entry.name)).sort();
}

async function metadata(source, filename) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(source)) hash.update(chunk);
  return { filename, sha256: hash.digest('hex'), size: (await stat(source)).size };
}

function put(prefix, filename, source) {
  command('npx', ['wrangler', 'r2', 'object', 'put', bucket + '/' + prefix + '/' + filename,
    '--file', source, '--remote'], join(root, 'dl-worker'));
}

async function main(args) {
  if (args.includes('--help') || !args.length) {
    console.log('Usage: node scripts/publish_r2.mjs <installer-directory> [--version X.Y.Z]\n' +
      '       node scripts/publish_r2.mjs --run-id <github-actions-run-id> [--version X.Y.Z]');
    return;
  }
  const inputs = [...args];
  const versionIndex = inputs.indexOf('--version');
  const explicitVersion = versionIndex === -1 ? null : inputs.splice(versionIndex, 2)[1];
  if ((versionIndex !== -1 && !new RegExp('^' + semver.source + '$').test(explicitVersion || '')) ||
      !(inputs.length === 1 && !inputs[0].startsWith('-') ||
        inputs.length === 2 && inputs[0] === '--run-id' && /^\d+$/.test(inputs[1]))) {
    throw new Error('Provide one installer directory or --run-id <id>, optionally with --version X.Y.Z');
  }

  const scratch = await mkdtemp(join(tmpdir(), 'biscuit-r2-'));
  try {
    const fromRun = inputs[0] === '--run-id';
    const download = join(scratch, 'artifacts');
    if (fromRun) command('gh', ['run', 'download', inputs[1], '-n', 'feiyu-linux-x64',
      '-n', 'feiyu-windows-x64', '--dir', download]);
    const sources = await installersIn(fromRun ? download : resolve(inputs[0]), fromRun);
    if (!sources.length) throw new Error('No installers found');
    if (fromRun && !['.exe', '.appimage', '.deb'].every(extension =>
      sources.some(source => source.toLowerCase().endsWith(extension)))) {
      throw new Error('The GitHub run must contain a Windows exe, Linux AppImage and Linux deb');
    }

    const files = new Map();
    const versions = new Set();
    const versionInName = new RegExp('(?:^|[ ._-])(' + semver.source + ')(?=(?:[._ -](?:amd64|x64|arm64))?\\.' +
      '(?:exe|appimage|deb|dmg)$)', 'i');
    for (const source of sources) {
      const filename = basename(source).replace(/^Biscuit Setup (.+)\.exe$/i, 'Biscuit.Setup.$1.exe');
      if (!/^[A-Za-z0-9_.() -]{1,200}$/.test(filename) || filename.includes('..')) {
        throw new Error('Unsupported installer filename: ' + filename);
      }
      if (files.has(filename)) throw new Error('Duplicate installer filename: ' + filename);
      const namedVersion = versionInName.exec(filename)?.[1];
      if (namedVersion) versions.add(namedVersion);
      files.set(filename, source);
    }
    const [detectedVersion] = versions;
    if (versions.size > 1 || (explicitVersion && detectedVersion && explicitVersion !== detectedVersion)) {
      throw new Error('Installers must all have the same version');
    }
    const version = explicitVersion || detectedVersion;
    if (!version) throw new Error('Cannot infer installer version. Specify --version X.Y.Z');

    const assets = [];
    for (const [filename, source] of files) assets.push(await metadata(source, filename));
    const sums = join(scratch, 'SHA256SUMS');
    await writeFile(sums, assets.map(asset => asset.sha256 + '  ' + asset.filename).join('\n') + '\n');
    const script = join(scratch, 'get.sh');
    await copyFile(join(root, 'get.sh'), script);
    files.set('SHA256SUMS', sums);
    files.set('get.sh', script);
    assets.push(await metadata(sums, 'SHA256SUMS'), await metadata(script, 'get.sh'));

    for (const prefix of ['v' + version, 'latest']) {
      for (const [filename, source] of files) put(prefix, filename, source);
    }
    const manifest = join(scratch, 'manifest.json');
    await writeFile(manifest, JSON.stringify({ version, assets }, null, 2) + '\n');
    put('latest', 'manifest.json', manifest);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});

import { build } from 'esbuild';
import { cp, mkdir, rm, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
await rm(path.join(root, 'dist'), { recursive: true, force: true });
await mkdir(path.join(root, 'dist'), { recursive: true });
await cp(path.join(root, 'ui'), path.join(root, 'dist'), { recursive: true });
await cp(path.join(root, 'icons/256.png'), path.join(root, 'dist/icon.png'));
const syntax = await build({ entryPoints: [path.join(root, 'renderer/syntax-worker.mjs')], bundle: true, metafile: true,
  outfile: path.join(root, 'dist/syntax-worker.js'), format:'iife', minify:true });
const workbench = await build({ entryPoints: [path.join(root, 'renderer/workbench.jsx')], bundle: true, metafile: true,
  outfile: path.join(root, 'dist/workbench.js'), format: 'iife', jsx: 'automatic', minify: true,
  define: { 'process.env.NODE_ENV': '"production"' } });
// Bundled parsers are dev dependencies. Their notices must travel with the
// worker, even when electron-builder excludes the original node_modules.
const packages = new Set();
for (const bundle of [syntax, workbench]) {
  for (const file of Object.keys(bundle.metafile.inputs)) {
    const match = path.resolve(file).split(path.sep).join('/').match(/^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\//);
    if (match) packages.add(match[1]);
  }
}
const notices = [];
for (const dir of [...packages].sort()) {
  const pkg = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'));
  let license = '';
  for (const cand of ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'LICENCE', 'license.md', 'license']) {
    try { license = await readFile(path.join(dir, cand), 'utf8'); break; } catch { /* try next */ }
  }
  notices.push(pkg.name + ' ' + pkg.version + '\n\n' + (license.trim() || `License: ${pkg.license || 'see package metadata'}`));
}
await writeFile(path.join(root, 'dist/THIRD-PARTY.txt'), notices.join('\n\n----\n\n') + '\n');
const html = await readFile(path.join(root, 'ui/index.html'), 'utf8');
await writeFile(path.join(root, 'dist/index.html'), html.replace('<head>', `<head>
<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'none'; object-src 'none'; frame-src biscuit-widget://host/; base-uri 'none'; form-action 'none'">
<link rel="stylesheet" href="workbench.css">`).replace('<script src="app.js"></script>', '<script src="workbench.js"></script>\n<script src="app.js"></script>'));

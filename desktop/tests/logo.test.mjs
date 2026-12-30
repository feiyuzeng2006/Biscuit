import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ui = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../ui');

test('minimal desktop chrome removes startup splash, meteorite SVG, and keeps favicon + theme toggle', async () => {
  const logo = await fs.readFile(path.join(ui, 'logo.svg'), 'utf8');
  const html = await fs.readFile(path.join(ui, 'index.html'), 'utf8');
  assert.match(logo, /<svg\b/);
  assert.doesNotMatch(html, /id="startup"/);
  assert.doesNotMatch(html, /smallmeteor|class="rock"|id="wake"/);
  assert.doesNotMatch(html, /id="botshop"/);
  assert.match(html, /id="theme-toggle"/);
});

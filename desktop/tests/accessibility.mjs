import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { startAudit } from './a11y.mjs';

const results = startAudit();
const directory = new URL('../test-results/', import.meta.url);
await mkdir(directory, { recursive: true });
try {
  await import('./first-use.mjs');
  await import('./studio.mjs');
  await import('./sidebar.mjs');
  await import('./visual-answer.mjs');
  await import('./evolve.mjs');
} finally {
  await writeFile(new URL('accessibility.json', directory), JSON.stringify(results, null, 2) + '\n');
}
const violations = results.flatMap(row => row.violations.map(issue => ({ screen: row.name, ...issue })));
assert.ok(results.length >= 32 && results.every(screen => screen.passed > 0));
assert.deepEqual(violations, []);
console.log('PASS', results.length, 'screens, axe-core', results[0].engine, '— review manual checks in test-results/accessibility.json');

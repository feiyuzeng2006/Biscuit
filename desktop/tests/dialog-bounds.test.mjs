import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fitDialog, workArea } from '../electron/dialog-bounds.mjs';

test('use the actual small work area, including negative monitor origins', () => {
  const work = { x: -480, y: -320, width: 380, height: 295 };
  assert.deepEqual(workArea({ workArea: work, bounds: { ...work, width: 800 } }), work);
  assert.deepEqual(workArea({ workArea: { ...work, width: 0 }, bounds: work }), work);
  for (const width of [240, 320, 420, 580, 744, 1920]) {
    for (const height of [120, 200, 360, 700, 1080]) {
      const area = { ...work, width, height };
      for (const y of [-3000, -250, 50, 1200]) {
        const current = { x: 410, y, width: 744, height: 132 };
        const next = fitDialog(current, { width: 744, height: 720 }, area);
        assert.ok(next.x >= area.x && next.x + next.width <= area.x + width);
        assert.ok(next.y >= area.y && next.y + next.height <= area.y + height);
      }
    }
  }
});

test('expanding, filtering and collapsing keep the same input edge', () => {
  const work = { x: 50, y: 30, width: 1024, height: 700 };
  for (const [y, dir] of [[60, 'down'], [560, 'up']]) {
    const compact = { x: 80, y, width: 744, height: 132 };
    const expanded = fitDialog(compact, { height: 436 }, work);
    assert.equal(expanded.dir, dir);
    assert.equal(expanded.y, dir === 'up' ? y + 132 - 436 : y);
    assert.deepEqual(fitDialog(expanded, { height: 436 }, work, dir), expanded);
    assert.deepEqual(fitDialog(expanded, { height: 132 }, work, dir), { ...compact, dir });
  }
});

test('workbench panels can use the whole work area even near the centre', () => {
  const area = { x: -900, y: 40, width: 900, height: 660 };
  assert.equal(workArea({ workArea: { ...area, width: 1, height: 1 }, bounds: area }), area);
  assert.equal(workArea({ bounds: { ...area, width: 1, height: 1 } }), null);
  const current = { x: -820, y: 350, width: 744, height: 132 };
  const next = fitDialog(current, { width: 1120, height: 700, force: true }, area);
  assert.deepEqual(next, { ...area, dir: 'up', x: -888, y: 52, width: 876, height: 636 });
});

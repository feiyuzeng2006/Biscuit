import test from 'node:test';
import assert from 'node:assert/strict';
import { tokens } from '../renderer/syntax.mjs';

test('preview grammars return ordered UTF-16 ranges, never rendered source', () => {
  const code = {
    js: '/* 🐕 */ const text = "<b>🐾</b>";', ts: 'export interface User { name: string }',
    tsx: 'const Title = (p: Props) => <b>{p.name}</b>', jsx: 'const title = <h1>Biscuit</h1>',
    py: 'def work():\n    return "测试"', go:'package main\nfunc main() {}', rs:'fn work() -> i32 { 0 }',
    cpp:'int main() { return 0; }', java:'public class Main {}', html:'<p id="hello">Hi</p>',
    css:'.item { color: #222; }', json:'{"result": 42}',
  };
  for (const [ext, text] of Object.entries(code)) {
    const ranges = tokens(ext, text);
    assert.ok(ranges.length > 0, ext);
    assert.equal(ranges.length % 3, 0);
    let last = 0;
    for (let i = 0; i < ranges.length; i += 3) {
      const [begin, end, kind] = ranges.slice(i, i + 3);
      assert.ok(Number.isInteger(begin) && Number.isInteger(end) && last <= begin && begin < end && end <= text.length);
      assert.match(kind, /^(?:name|literal|keyword|number|comment)$/);
      if (ext === 'js' && kind === 'literal') assert.equal(text.slice(begin, end), '"<b>🐾</b>"');
      last = end;
    }
  }
});

test('unknown file types and large previews keep plain text', () => {
  assert.deepEqual(tokens('txt', 'return 42;'), []);
  assert.deepEqual(tokens('constructor', '<svg>'), []);
  assert.deepEqual(tokens('ts', 'return 42;'.repeat(34001)), []);
});

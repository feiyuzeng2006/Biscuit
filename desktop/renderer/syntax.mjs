// Local, read-only token ranges. No markup, theme styles or source text ever
// come back from the worker. Indices are UTF-16 offsets in the original file.
import { highlightTree, tagHighlighter, tags as t } from '@lezer/highlight';
import { parser as js } from '@lezer/javascript';
import { parser as py } from '@lezer/python';
import { parser as css } from '@lezer/css';
import { parser as html } from '@lezer/html';
import { parser as json } from '@lezer/json';
import { parser as rust } from '@lezer/rust';
import { parser as cpp } from '@lezer/cpp';
import { parser as go } from '@lezer/go';
import { parser as java } from '@lezer/java';

const ts = js.configure({ dialect:'ts' });
const formats = new Map(Object.entries({
  js, mjs:js, cjs:js, jsx:js.configure({ dialect:'jsx' }),
  ts, cts:ts, mts:ts, tsx:js.configure({ dialect:'ts jsx' }),
  py, pyi:py, css, html, htm:html, json, rs:rust, go, java,
  c:cpp, cpp, h:cpp, cc:cpp, cxx:cpp, hpp:cpp,
}));
const colors = tagHighlighter([
  { tag:[t.keyword, t.modifier, t.controlKeyword, t.self, t.bool, t.null], class:'keyword' },
  { tag:[t.typeName, t.className, t.tagName, t.function(t.variableName), t.function(t.propertyName)], class:'name' },
  { tag:[t.string, t.regexp, t.special(t.string)], class:'literal' },
  { tag:[t.number, t.atom, t.constant(t.variableName)], class:'number' },
  { tag:t.comment, class:'comment' },
]);

export function tokens(extension, source) {
  const parser = formats.get(extension);
  const ranges = [];
  if (!parser || source.length > 340_000) return ranges;
  highlightTree(parser.parse(source), colors, (from, to, kind) => {
    ranges.push(from, to, kind.split(' ', 1)[0]);
  });
  return ranges;
}


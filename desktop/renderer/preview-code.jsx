import React, { useEffect, useRef } from 'react';

// CSS highlights keep a single selectable text node and avoid turning
// thousands of tokens into DOM elements. Paint only near-visible lines.
const supported = /[.](?:[mc]?[jt]s|[jt]sx|pyi?|css|html?|json|rs|go|java|c|cc|cpp|h|hpp|cxx)$/i;
const names = ['keyword', 'name', 'literal', 'number', 'comment'];

export function lineOffsets(text) {
  const offsets = [0], endings = /\r\n?|\n/g;
  while (endings.test(text)) offsets.push(endings.lastIndex);
  return offsets;
}

export function lineAt(offsets, position) {
  let low = 0, high = offsets.length;
  while (low < high) {
    const m = (low + high) >> 1;
    if (offsets[m] <= position) low = m + 1;
    else high = m;
  }
  return low;
}

export function PreviewCode({ file, text, offsets, lineHeight }) {
  const code = useRef(null);
  useEffect(() => {
    if (!CSS.highlights || !text || text.length > 340_000 || !supported.test(file)) return;
    const node = code.current;
    const plain = node.firstChild;
    const pane = node.closest('.file-preview');
    const worker = new Worker('syntax-worker.js');
    const timeout = setTimeout(() => worker.terminate(), 2500);
    let ranges;
    let frame;
    let previous = -1;
    function paint() {
      frame = 0;
      if (!ranges?.length || !plain.isConnected) return;
      const top = Math.floor(pane.scrollTop / lineHeight);
      const screen = Math.max(Math.ceil(pane.clientHeight / lineHeight), 30);
      if (previous >= 0 && Math.abs(top - previous) < screen / 2) return;
      previous = top;
      const start = offsets[Math.max(0, top - screen)] || 0;
      const end = offsets[top + 2 * screen] ?? text.length;
      let low = 0, high = ranges.length / 3;
      while (low < high) {
        const mid = (low + high) >> 1;
        if (ranges[mid * 3 + 1] <= start) low = mid + 1;
        else high = mid;
      }
      const colors = new Map(names.map(name => [name, new Highlight()]));
      for (let i = low * 3, count = 0; i < ranges.length && ranges[i] < end && count < 4000; i += 3, ++count) {
        const fragment = new StaticRange({
          startContainer: plain, startOffset: ranges[i], endContainer: plain, endOffset: ranges[i + 1],
        });
        colors.get(ranges[i + 2])?.add(fragment);
      }
      for (const [name, color] of colors) CSS.highlights.set('preview-' + name, color);
      node.dataset.highlighted = 'true';
    }
    function schedule() { if (!frame) frame = requestAnimationFrame(paint); }
    const observer = new ResizeObserver(() => { previous = -1; schedule(); });
    worker.onmessage = ({ data }) => {
      ranges = data;
      worker.terminate();
      clearTimeout(timeout);
      schedule();
    };
    worker.postMessage({ extension: file.split('.').at(-1).toLowerCase(), text });
    pane.addEventListener('scroll', schedule, {passive:true});
    observer.observe(pane);
    return () => {
      observer.disconnect();
      clearTimeout(timeout);
      worker.terminate();
      if (frame) cancelAnimationFrame(frame);
      pane.removeEventListener('scroll', schedule);
      for (const name of names) CSS.highlights.delete('preview-' + name);
      delete node.dataset.highlighted;
    };
  }, [file, text, offsets, lineHeight]);
  return <pre><code ref={code}>{text}</code></pre>;
}


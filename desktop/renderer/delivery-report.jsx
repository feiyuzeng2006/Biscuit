import React, { useLayoutEffect, useRef, useState } from 'react';
import { Clipboard, FileDown, LockKeyhole, RefreshCw } from 'lucide-react';

// Keep the desktop's frame-src 'none' policy. Use an isolated print surface and
// a positive list of inert elements, even for our own backend's report.
const tags = new Set(
  (
    'article header footer main svg g path h1 h2 strong time small p ol li div span ' +
    'table thead tbody tr th td br b code dl dt dd'
  ).split(' '),
);
const attrs = new Set(['aria-hidden', 'aria-label', 'class', 'data-label', 'fill', 'd', 'transform', 'viewBox']);
function staticNode(source) {
  if (source.nodeType === Node.TEXT_NODE) return document.createTextNode(source.data);
  if (!tags.has(source.localName)) return document.createDocumentFragment();
  const node = document.createElementNS(source.namespaceURI, source.localName);
  for (const a of source.attributes) if (attrs.has(a.name)) node.setAttribute(a.name, a.value);
  for (const child of source.childNodes) node.append(staticNode(child));
  return node;
}

function Paper({ html }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const root = ref.current.shadowRoot || ref.current.attachShadow({ mode: 'open' });
    const page = new DOMParser().parseFromString(html, 'text/html');
    const style = document.createElement('style');
    style.textContent =
      (page.querySelector('style')?.textContent || '').replaceAll('body{', ':host{') +
      '\n:host{display:block;color-scheme:light}article{margin:0 auto;padding:30px 4.5%}';
    root.replaceChildren(style, staticNode(page.querySelector('article')));
  }, [html]);
  return <div className="dv-paper" ref={ref} />;
}

export function Share({ plan, source, notice, save }) {
  const ref = useRef(null);
  const [message, setMessage] = useState('');
  const copy = async () => {
    ref.current.focus();
    ref.current.select();
    try {
      await navigator.clipboard.writeText(source);
      setMessage('标准已复制');
    } catch {
      setMessage('已选中，可按 Ctrl+C 或 ⌘C 复制');
    }
  };
  return (
    <>
      <section className="dv-body dv-compose">
        <div className="dv-column">
          <h3>共享第 {plan.number} 版标准</h3>
          <p>同事打开同一仓库，在「新建验收 → 导入标准」选择 JSON 文件或粘贴内容，重新确认后即可复验。</p>
          <p className="dv-notice">
            包含要求、相对路径、测试摘要和示例数据。请检查敏感信息，仅发给可信同事。不会附带代码和运行记录。
          </p>
          <small>
            可与报告中的标准文件摘要核对　
            <code title={plan.standard_sha}>SHA-256　{plan.standard_sha.slice(0, 12)}</code>
          </small>
          <textarea
            ref={ref}
            readOnly
            aria-label="标准 JSON"
            className="mono"
            spellCheck={false}
            value={source}
            rows={12}
          />
        </div>
      </section>
      <footer>
        <span role="status" className="dv-fine" title={notice || undefined}>
          {notice || message}
        </span>
        <span className="dv-push" />
        <button className="act" onClick={copy}>
          <Clipboard size={15} />
          复制标准
        </button>
        <button className="primary" onClick={save}>
          <FileDown size={15} />
          导出 JSON
        </button>
      </footer>
    </>
  );
}

export function Report({ report, options, preview, save, notice, busy }) {
  const controls = [
    ['titles', '要求原文'],
    ['examples', '样例与实际值'],
    ['targets', '文件、函数与目标用例名'],
  ];
  const [saving, setSaving] = useState(false);
  const write = async () => {
    setSaving(true);
    try {
      await save();
    } finally {
      setSaving(false);
    }
  };
  return (
    <>
      <div className="dv-share-options">
        <span>
          <LockKeyhole size={15} />
          选择报告内容
        </span>
        {controls.map(([name, title]) => (
          <label key={name}>
            <input
              type="checkbox"
              checked={!!options[name]}
              disabled={!!busy || saving}
              onChange={(e) => preview({ ...options, [name]: e.target.checked })}
            />
            {title}
          </label>
        ))}
        <span className="dv-push" />
        <button className="chip" aria-label="刷新预览" disabled={!!busy || saving} onClick={() => preview(options)}>
          <RefreshCw size={16} />
        </button>
      </div>
      <section className="dv-body dv-proof" aria-busy={!!busy} tabIndex={0} aria-label="离线报告预览">
        <Paper html={report.html} />
      </section>
      <footer>
        <span className="dv-fine" role="status" title={notice || undefined}>
          {notice ||
            (report.redactions
              ? '已隐藏 ' + report.redactions + ' 处疑似敏感内容，请继续核对。'
              : '请核对分享内容。报告可离线查看和打印。')}
        </span>
        <span className="dv-push" />
        <button disabled={!!busy || saving} className="primary" onClick={write}>
          <FileDown size={16} />
          {saving ? '正在保存…' : '导出 HTML'}
        </button>
      </footer>
    </>
  );
}

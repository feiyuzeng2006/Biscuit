import React, { memo, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createPortal, flushSync } from 'react-dom';
import { ArrowLeft, AtSign, File, Folder, RefreshCw, X } from 'lucide-react';
import { lineAt, lineOffsets, PreviewCode } from './preview-code.jsx';
import { UpdateNotice } from './updates.jsx';
import './studio.jsx';
import './openui-surface.jsx';
import './workbench.css';

const desktop = window.feiyuDesktop;
const invoke = (command, args) => desktop.core.invoke(command, args);
const errorText = error => String(error?.message || error).replace(/^Error invoking remote method '[^']+': Error: /, '');
const filesToggle = document.getElementById('act-files');
const LINE_HEIGHT = 20;

function TextPreview({ file, content, line, offsets, onSelect }) {
  const numbers = useRef(null);
  const viewer = useRef(null);
  useEffect(() => {
    const node = viewer.current.querySelector('code').firstChild;
    function selected() {
      const selection = document.getSelection();
      if (!node || !selection?.rangeCount || selection.isCollapsed) return onSelect(null);
      const range = selection.getRangeAt(0);
      if (range.startContainer !== node || range.endContainer !== node) return onSelect(null);
      onSelect([lineAt(offsets, range.startOffset), lineAt(offsets, Math.max(0, range.endOffset - 1))]);
    }
    document.addEventListener('selectionchange', selected);
    return () => { document.removeEventListener('selectionchange', selected); onSelect(null); };
  }, [offsets, onSelect]);
  useLayoutEffect(() => {
    const pane = viewer.current.closest('.file-preview');
    const gutter = numbers.current;
    const last = offsets.length;
    gutter.style.width = `calc(${String(last).length}ch + 18px)`;
    const target = line > 0 && line <= last ? line : 0;
    if (target) {
      viewer.current.style.setProperty('--target-top', ((target - 1) * LINE_HEIGHT + 6) + 'px');
      viewer.current.dataset.line = target;
    } else delete viewer.current.dataset.line;
    pane.scrollTo(0, target ? Math.max(0, (target - 1) * LINE_HEIGHT - pane.clientHeight / 3) : 0);
    let firstLine = -1;
    let count = 0;
    function updateNumbers() {
      const first = Math.floor(pane.scrollTop / LINE_HEIGHT);
      const visible = Math.min(last - first, Math.ceil(pane.clientHeight / LINE_HEIGHT) + 2);
      if (first === firstLine && count === visible) return;
      firstLine = first;
      count = visible;
      const rows = Array.from({ length: visible }, (_, index) => first + index + 1).join('\n');
      const fragment = document.createDocumentFragment();
      fragment.append(document.createTextNode(rows));
      gutter.replaceChildren(fragment);
      gutter.style.top = first * LINE_HEIGHT + 'px';
    }
    const resize = new ResizeObserver(updateNumbers);
    resize.observe(pane);
    pane.addEventListener('scroll', updateNumbers, { passive: true });
    updateNumbers();
    return () => { resize.disconnect(); pane.removeEventListener('scroll', updateNumbers); };
  }, [offsets, line]);
  return <div ref={viewer} className="preview-text">
    <div className="preview-gutter" aria-hidden="true"><pre ref={numbers} /></div>
    <PreviewCode file={file} text={content} offsets={offsets} lineHeight={LINE_HEIGHT}/>
  </div>;
}

const FileRow = memo(function FileRow({ entry, selected, openEntry }) {
  const Icon = entry.directory ? Folder : File;
  return <button type="button" className="file-row" aria-pressed={selected} data-selected={selected}
    title={entry.path} onClick={() => openEntry(entry)}>
    <Icon className="icon file-kind" aria-hidden="true" /><span>{entry.name}</span>
  </button>;
});

function Workbench() {
  const [open, setOpen] = useState(() => {
    try { return localStorage.getItem('feiyu.files.open') === 'yes'; } catch { return false; }
  });
  const [workspace, setWorkspace] = useState('');
  const [directory, setDirectory] = useState('.');
  const [entries, setEntries] = useState([]);
  const [filter, setFilter] = useState('');
  const [tabs, setTabs] = useState([]);
  const [selected, setSelected] = useState('');
  const [preview, setPreview] = useState(null);
  const [lines, setLines] = useState(null);
  const offsets = useMemo(() => preview?.kind === 'text' ? lineOffsets(preview.content) : null, [preview]);
  const quote = () => document.dispatchEvent(new CustomEvent('biscuit:mention',
    { detail: { path: selected, lines } }));
  const [error, setError] = useState('');
  const [fileError, setFileError] = useState('');
  const [loading, setLoading] = useState(false);
  const [tick, refresh] = useState(0);
  const [status, setStatus] = useState({ state: 'starting' });
  const fileGeneration = useRef(0);
  const directoryGeneration = useRef(0);
  const switching = useRef(false);
  const tabsList = useRef(null);
  const interruptedPreview = useRef(null);
  const query = useDeferredValue(filter.trim().toLowerCase());
  const visible = useMemo(() => query ? entries.filter(entry => entry.searchName.includes(query)) : entries, [entries, query]);

  useLayoutEffect(() => {
    const stop = desktop.event.listen('feiyu://state', e => setStatus(e.payload));
    const pending = () => {
      switching.current = true;
      interruptedPreview.current = document.getElementById('file-preview')?.getAttribute('aria-busy') === 'true'
        ? tabsList.current?.querySelector('[aria-selected="true"]')?.title : null;
      ++fileGeneration.current;
      ++directoryGeneration.current;
    };
    const stable = () => {
      switching.current = false;
      const path = interruptedPreview.current;
      interruptedPreview.current = null;
      if (path) void selectFile(path);
      refresh(n => n + 1);
    };
    const changed = e => {
      ++fileGeneration.current;
      ++directoryGeneration.current;
      switching.current = false;
      interruptedPreview.current = null;
      setWorkspace(e.detail);
      setDirectory('.');
      setEntries([]);
      setTabs([]);
      setSelected('');
      setPreview(null);
      setFileError('');
      setFilter('');
    };
    const toggle = () => setOpen(value => !value);
    const jump = ({ detail }) => {
      if (switching.current || !detail?.path) return;
      setOpen(true);
      const parent = detail.path.split('/').slice(0, -1).join('/') || '.';
      goTo(parent);
      refresh(n => n + 1);
      void selectFile(detail.path, detail.line);
    };
    const requestToggle = () => document.dispatchEvent(new Event('feiyu:files'));
    const key = e => {
      if (e.defaultPrevented || e.isComposing || e.repeat || document.querySelector('dialog[open]')) return;
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'e') { e.preventDefault(); requestToggle(); }
    };
    try {
      const savedWidth = Number(localStorage.getItem('feiyu.files.width'));
      if (savedWidth >= 260 && savedWidth <= 760) {
        document.documentElement.style.setProperty('--file-width', savedWidth + 'px');
      }
    } catch { /* Optional layout preference. */ }
    filesToggle.addEventListener('click', requestToggle);
    document.addEventListener('feiyu:files', toggle);
    document.addEventListener('biscuit:preview', jump);
    document.addEventListener('feiyu:workspace', changed);
    document.addEventListener('feiyu:workspace-pending', pending);
    document.addEventListener('feiyu:workspace-stable', stable);
    document.addEventListener('keydown', key);
    return () => {
      stop();
      filesToggle.removeEventListener('click', requestToggle);
      document.removeEventListener('feiyu:files', toggle);
      document.removeEventListener('biscuit:preview', jump);
      document.removeEventListener('feiyu:workspace', changed);
      document.removeEventListener('feiyu:workspace-pending', pending);
      document.removeEventListener('feiyu:workspace-stable', stable);
      document.removeEventListener('keydown', key);
    };
  }, []);
  useLayoutEffect(() => {
    document.body.dataset.files = open ? 'on' : 'off';
    filesToggle.setAttribute('aria-pressed', String(open));
    if (open && matchMedia('(max-width: 759px)').matches) {
      document.querySelector('.files-filter')?.focus();
    }
    try { localStorage.setItem('feiyu.files.open', open ? 'yes' : 'no'); } catch { /* Window-only preference. */ }
  }, [open]);
  useEffect(() => {
    if (!workspace || !open || switching.current) return;
    const generation = ++directoryGeneration.current;
    const current = () => generation === directoryGeneration.current;
    setLoading(true);
    setError('');
    invoke('list_files', { path: directory })
      .then(rows => {
        if (current()) setEntries(rows.map(row => ({ ...row, searchName: row.name.toLowerCase() })));
      })
      .catch(e => { if (current()) { setEntries([]); setError(errorText(e)); } })
      .finally(() => { if (current()) setLoading(false); });
    return () => { if (current()) ++directoryGeneration.current; };
  }, [workspace, directory, open, tick]);

  async function selectFile(path, line = 0) {
    if (switching.current) return;
    const generation = ++fileGeneration.current;
    setSelected(path);
    setPreview(null);
    setFileError('');
    setTabs(current => current.includes(path) ? current : [...current, path].slice(-8));
    try {
      const data = await invoke('preview_file', { path });
      if (fileGeneration.current === generation) setPreview({ ...data, line });
    } catch (e) {
      if (fileGeneration.current === generation) setFileError(errorText(e));
    }
  }

  function closeFile(path) {
    const remaining = tabs.filter(tab => tab !== path);
    setTabs(remaining);
    if (selected !== path) return;
    ++fileGeneration.current;
    const next = remaining[Math.min(tabs.indexOf(path), remaining.length - 1)];
    if (next && !switching.current) void selectFile(next);
    else { setSelected(''); setPreview(null); setFileError(''); }
  }

  function closeTab(path) {
    closeFile(path);
    requestAnimationFrame(() => {
      const target = tabsList.current?.querySelector('[aria-selected="true"]')
        || document.querySelector('.files-list [aria-pressed="true"], .files-filter');
      target?.focus();
    });
  }

  function goTo(path) {
    if (switching.current) return;
    ++directoryGeneration.current;
    setDirectory(path);
    setFilter('');
  }

  const openEntry = React.useCallback(entry => {
    if (entry.directory) goTo(entry.path);
    else void selectFile(entry.path);
  }, []);
  const fileRows = useMemo(() => visible.map(entry =>
    <FileRow key={entry.path} entry={entry} selected={entry.path === selected} openEntry={openEntry} />
  ), [visible, selected, openEntry]);

  useLayoutEffect(() => {
    const activeTab = tabsList.current?.querySelector('[aria-selected="true"]');
    activeTab?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [selected, open]);

  function navigateTabs(event) {
    if (!event.target.matches('[role="tab"]') || event.isComposing) return;
    const index = [...tabsList.current.querySelectorAll('[role="tab"]')].indexOf(event.target);
    const targets = {
      ArrowLeft: (index - 1 + tabs.length) % tabs.length, ArrowRight: (index + 1) % tabs.length,
      Home: 0, End: tabs.length - 1,
    };
    if (event.key === 'Delete' && index >= 0) {
      event.preventDefault();
      closeTab(tabs[index]);
      return;
    }
    if (!Object.hasOwn(targets, event.key)) return;
    event.preventDefault();
    const next = targets[event.key];
    void selectFile(tabs[next]);
    tabsList.current.querySelectorAll('[role="tab"]')[next]?.focus();
  }

  function resizeFiles(event) {
    if (event.button !== 0 || matchMedia('(max-width: 759px)').matches) return;
    event.preventDefault();
    const handle = event.currentTarget;
    handle.dataset.dragging = '1';
    document.body.style.cursor = 'col-resize';
    const move = e => {
      const width = Math.round(Math.max(260, Math.min(window.innerWidth - 360, window.innerWidth - e.clientX)));
      document.documentElement.style.setProperty('--file-width', width + 'px');
    };
    const up = () => {
      delete handle.dataset.dragging;
      document.body.style.cursor = '';
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      const current = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--file-width'), 10);
      if (current >= 260) try { localStorage.setItem('feiyu.files.width', String(current)); } catch {}
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  }

  return <>
    {createPortal(<UpdateNotice />, document.getElementById('update-slot'))}
    {status.state === 'error' && <div className="backend-error" role="alert">
      <span>{status.message}</span>
      <button onClick={() => { setStatus({ state: 'starting' }); document.dispatchEvent(new Event('feiyu:reconnect')); }}>重新连接</button>
    </div>}
    <section className="files-panel" aria-label="工作区文件" data-preview={!!selected} hidden={!open}>
      <header className="files-head"><strong>工作区文件</strong><div>
        <button type="button" className="chip" aria-label="刷新文件" title="刷新文件"
          onClick={() => { refresh(n => n + 1); if (selected) void selectFile(selected); }}><RefreshCw className="icon" /></button>
        <button type="button" className="chip" aria-label="收起文件面板" title="收起文件面板"
          onClick={() => { setOpen(false); filesToggle.focus(); }}><X className="icon" /></button>
      </div></header>
      <div className="files-location" title={workspace + '/' + directory}>
        <button type="button" className="chip" disabled={directory === '.'} aria-label="上一级目录"
          onClick={() => goTo(directory.split('/').slice(0, -1).join('/') || '.')}><ArrowLeft className="icon" /></button>
        <span>{directory === '.' ? (workspace.split(/[\\/]/).filter(Boolean).at(-1) || '工作台') : directory}</span>
      </div>
      <input className="files-filter" type="search" aria-label="筛选文件" placeholder="筛选当前目录…" value={filter}
        onChange={e => setFilter(e.target.value)} />
      <div className="files-list" aria-busy={loading}>
        {loading ? <p className="files-empty">正在读取…</p> : error ?
          <p role="alert" className="files-empty">{error} <button onClick={() => refresh(n => n + 1)}>刷新</button></p> :
          !entries.length ? <p className="files-empty">这个目录还没有文件</p> :
          !visible.length ? <p className="files-empty">没有匹配的条目 <button onClick={() => setFilter('')}>清空筛选</button></p> :
          fileRows}
      </div>
      {tabs.length > 0 && <div className="file-tabs" ref={tabsList} style={{ '--tab-count': tabs.length }}>
        <div className="file-tablist" role="tablist" aria-label="已打开的文件" onKeyDown={navigateTabs}>
          {tabs.map((tab, index) => <button key={tab} className="file-tab" id={'file-tab-' + index}
            type="button" role="tab" aria-selected={tab === selected} tabIndex={tab === selected ? 0 : -1}
            aria-controls="file-preview" aria-keyshortcuts="Delete" title={tab}
            onClick={() => void selectFile(tab)}>{tab.split('/').at(-1)}</button>)}
        </div>
        {tabs.map((tab, index) => <button key={tab} type="button" className="file-close" style={{ gridColumn: index + 1 }}
          tabIndex={tab === selected ? 0 : -1} aria-label={`关闭 ${tab}`} onClick={() => closeTab(tab)}>
          <X className="icon" />
        </button>)}
      </div>}
      <div className="file-preview" id="file-preview" role={selected ? 'tabpanel' : 'region'}
        aria-labelledby={selected ? 'file-tab-' + tabs.indexOf(selected) : undefined}
        aria-label="文件预览" aria-busy={!!selected && !fileError && !preview} tabIndex={selected ? 0 : undefined}>
        {!selected ? <p className="preview-empty">选择文件进行只读预览</p> :
          fileError ? <p className="files-empty" role="alert">{fileError}</p> :
          !preview ? <p className="files-empty">正在打开…</p> :
          preview.kind === 'image' ? <div className="preview-image"><img src={preview.content} alt={selected} /></div> :
          <TextPreview key={selected} file={selected} content={preview.content} line={preview.line}
            offsets={offsets} onSelect={setLines}/>}
      </div>
      {selected && <footer className="preview-footer"><span title={selected}>{selected}</span>
        <span>{preview?.line > 0 && preview.line <= offsets?.length ? '第 ' + preview.line + ' 行 · ' : ''}只读预览</span>
        {offsets && !/["\r\n]/.test(selected) && <button type="button" className="quote-source"
          title={lines ? '发送时将按这些行号读取项目文件' : '将文件加入输入框，选中代码可仅引用选中的行'}
          onMouseDown={e => e.preventDefault()} onClick={quote}>
          <AtSign size={13}/>{lines ? '引用 ' + (lines[0] === lines[1] ? lines[0] : lines.join('–')) + ' 行' : '引用文件'}
        </button>}</footer>}
    </section>
    {open && <div className="pane-resizer pane-resizer--files" onPointerDown={resizeFiles} aria-hidden="true" />}
  </>;
}

if (desktop) {
  const root = createRoot(document.getElementById('workbench'));
  // The workspace listener must exist before app.js can reconnect to a running backend.
  flushSync(() => root.render(<Workbench />));
}

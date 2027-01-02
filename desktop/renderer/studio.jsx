import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createPortal } from 'react-dom';
import { ArrowUpRight, Braces, CornerDownLeft, AtSign, LocateFixed, FileCode2, Search, TextSearch, X } from 'lucide-react';
import { ProjectMap } from './project-map.jsx';
import { Activity, ActivityLink } from './activity.jsx';
import { Delivery } from './delivery.jsx';
import { Connections, createClients } from './connections.jsx';
import { BiscuitPass } from './pass.jsx';

const desktop = window.feiyuDesktop;
const invoke = (command, args) => desktop.core.invoke(command, args);
const nameOf = path => path.split(/[\\/]/).filter(Boolean).at(-1) || path;
const abort = () => new DOMException('已取消', 'AbortError');

// Inline editorial panel mounted inside a streaming terminal card in #stream.
// Closing returns focus to the composer while keeping terminal buffers & drafts intact.
function Sheet({ label, close, children, kind, host }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    (node.querySelector('[data-initial]') || node.querySelector('input, button'))?.focus({ preventScroll: true });
  }, []);
  if (!host) return null;
  return createPortal(<section ref={ref} aria-label={label} className={'studio-inline ' + kind}
    onKeyDown={e => {
      if (e.key === 'Escape' && !e.defaultPrevented && !document.activeElement?.closest('.client-console')) {
        e.preventDefault();
        e.stopPropagation();
        close();
      }
    }}>
    {children}
  </section>, host);
}

const sections = { symbols: '符号定义', users: '引用', imports: '依赖', tests: '相关测试' };

function relations(file, section, query) {
  if (!file) return null;
  const needle = query.trim().toLowerCase();
  const rows = file[section].filter(item => (item.name || item.path).toLowerCase().includes(needle))
    .map(item => {
      if (section === 'symbols') return { path: file.path, line: item.line, symbol: item.name };
      // Outgoing edges are located in the current file. The target should
      // open at its own start, never at an unrelated import line.
      if (section === 'imports') return { path: item.path, line: 0, source: item.line };
      return item;
    });
  if (section === 'symbols') rows.sort((a, b) => a.line - b.line);
  return { rows, matches: rows.length };
}

function Finder({ api, close, visible, focusFile, needDesk, scope, host }) {
  const file = scope?.row;
  const [section, setSection] = useState(scope?.section);
  const [query, setQuery] = useState('');
  const [clipped, setClipped] = useState(false);
  const multiline = !file && query.includes('\n');
  const [active, setActive] = useState(0);
  const [size, setSize] = useState(48);
  const [results, setReply] = useState(null);
  const reply = useMemo(() => relations(file, section, query) || results, [file, section, query, results]);
  const list = useRef(null);
  const input = useRef(null);
  useLayoutEffect(() => { input.current?.focus(); }, [multiline]);
  useEffect(() => {
    if (needDesk || file) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      api.request('code_map', { lane: 'find', query }, controller.signal)
        .then(setReply).catch(error => {
          if (!controller.signal.aborted) setReply({ error: error.message });
        });
    }, query ? 110 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [api, query, needDesk, file]);
  const rows = reply?.rows || [];
  const frames = rows.filter(row => row.frame).length;
  const chosen = rows[active];
  useLayoutEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [active, reply]);
  function paste(event) {
    if (file) return;
    const log = event.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n').trim();
    if (!log.includes('\n') && log.length <= 8192) return;
    event.preventDefault();
    // Keep the title and final exception. Never send this to the task editor.
    const clip = log.length > 8192;
    const start = log.slice(0, 4096).replace(/[\ud800-\udbff]$/, '');
    const end = log.slice(-4095).replace(/^[\udc00-\udfff]/, '');
    filter(clip ? start + '\n' + end : log, clip);
  }
  function filter(value, clip = false) {
    setClipped(clip);
    setQuery(value);
    setReply(null);
    setActive(0);
    setSize(48);
    list.current?.scrollTo(0, 0);
  }
  function pick(item, action) {
    if (!item) return;
    close();
    if (action === 'map') focusFile(item);
    else if (action === 'reference') requestAnimationFrame(() =>
      api.mention(item.path, item.frame ? [item.line, item.line] : null));
    else if (action === 'source') api.preview({ path: file.path, line: item.source });
    else api.preview(item);
  }
  function navigate(event) {
    if (event.nativeEvent.isComposing || !rows.length) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const next = (active + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
      setActive(next);
      if (next >= size) setSize(next + 48);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      pick(chosen, event.shiftKey ? 'reference' : visible && (event.metaKey || event.ctrlKey) ? 'map' : 'preview');
    }
  }
  return <Sheet host={host} label={file ? '文件关系' : '查找代码'} kind="finder" close={close}>
    <header>{multiline ? <><TextSearch size={20}/>
      <div className="finder-log">
        <strong>本地定位</strong><small>{clipped ? '内容过长，已保留开头和结尾' : query.split('\n').length + ' 行文本'}</small>
      </div>
      <button type="button" className="act" onClick={() => filter('')}>清除</button>
    </> : <><Search size={20} />
      <input ref={input} role="combobox" aria-label={file ? '筛选文件关系' : '文件、函数或关键词'} maxLength={file ? 240 : 8192} autoComplete="off" spellCheck="false"
        aria-autocomplete="list" aria-expanded="true" aria-controls="code-results"
        aria-activedescendant={chosen ? 'candidate-' + active : undefined} value={query}
        onChange={e => filter(e.target.value)} onPaste={paste}
        onKeyDown={navigate} placeholder={file ? '筛选 ' + file.path : '文件、函数、路径:行号，或粘贴报错信息'} />
    </>}
      <button type="button" className="chip" aria-label="关闭" onClick={close}><X size={17} /></button>
    </header>
    {multiline && <textarea ref={input} className="finder-log-text" rows={4} aria-label="报错或问题描述"
      aria-controls="code-results" aria-activedescendant={chosen ? 'candidate-' + active : undefined}
      maxLength={8192} autoComplete="off" spellCheck="false" value={query} onPaste={paste}
      onChange={e => filter(e.target.value)} onKeyDown={navigate}/>}
    {needDesk ? <div className="finder-note"><button className="act act--go" onClick={() => {
      close(); api.pickDesk();
    }}>选择项目文件夹</button></div> : <>
      {file && <nav className="finder-sections" aria-label="文件关系">
        {Object.entries(sections).map(([key, title]) => <button key={key} aria-pressed={section === key}
          onClick={() => { setSection(key); filter(''); input.current?.focus(); }}>
          {title}<span>{file[key].length}</span>
        </button>)}
      </nav>}
      <p className="finder-caption" role="status" title={file?.path}>{!reply ? '正在查找…' : reply.error ? reply.error :
        file ? file.path + (query ? ' · 匹配 ' + reply.matches + ' 项' : !rows.length ? ' · 未找到' : '') :
        (!rows.length ? '没有匹配的源文件或符号' : frames ? '定位到 ' + frames + ' 个报错文件' +
          (rows.length > frames ? '，其余为相关候选' : '') : query ? '匹配 ' + reply.matches + ' 个文件' +
          (reply.matches > rows.length ? '，显示前 ' + rows.length + ' 个' : '') : '项目中的文件')}
        {reply?.partial && '（部分索引）'}</p>
      <div id="code-results" role="listbox" aria-label="代码位置" ref={list} aria-busy={!reply}
        onScroll={e => {
          const box = e.currentTarget;
          if (size < rows.length && box.scrollTop + box.clientHeight > box.scrollHeight - 250)
            setSize(size + 48);
        }}>
        {rows.slice(0, size).map((row, index) => <button key={row.path + ':' + row.line + ':' + index}
          aria-posinset={index + 1} aria-setsize={rows.length} tabIndex={-1} type="button" role="option"
          id={'candidate-' + index} title={row.path + ':' + row.line} aria-selected={index === active}
          data-frame={row.frame || undefined}
          onPointerMove={() => setActive(index)} onClick={() => pick(row)}>
          {row.symbol ? <Braces size={17}/> : <FileCode2 size={17} />}
          <span><b>{row.symbol || nameOf(row.path)}</b><small>{row.path}</small></span>
          <code>{row.frame ? '报错位置 · ' : row.hops ? (row.hops === 1 ? '直接引用 · ' : '间接引用 · ') : ''}
            {row.source ? '导入于 L' + row.source : row.frame || row.line > 1 || file || row.symbol ? 'L' + row.line : row.language}</code>
          <CornerDownLeft size={15} />
        </button>)}
      </div>
      <footer>
        <button disabled={!chosen} onClick={() => pick(chosen)}><ArrowUpRight size={15}/>打开<kbd>↵</kbd></button>
        {chosen?.source && <button onClick={() => pick(chosen, 'source')}>定位导入行</button>}
        <button disabled={!chosen} onClick={() => pick(chosen, 'reference')}><AtSign size={14}/>{chosen?.frame ? '引用该行' : '引用'}<kbd>Shift ↵</kbd></button>
      </footer>
    </>}
  </Sheet>;
}

function Studio({ api, workspace, status, visible, needDesk, panel, panelHost, models, modelsTrusted, connections, passVisible }) {
  const [focus, setFocus] = useState(null);
  const close = () => api.open(null);
  const BoundSheet = useMemo(() => (props) => <Sheet {...props} host={panelHost}/>, [panelHost]);
  return <>
    {visible && <ProjectMap api={api} workspace={workspace} needDesk={needDesk} status={status}
      focus={focus} focusFile={setFocus} />}
    {!visible && <ActivityLink api={api} status={status}/>}
    {panel === 'delivery' && panelHost && <Delivery Sheet={BoundSheet} api={api} workspace={workspace}
      needDesk={needDesk} status={status} close={close}/>}
    {panel === 'activity' && panelHost && status.activity && <Sheet host={panelHost} label="任务记录" kind="activity-panel" close={close}>
      <Activity key={status.activity.task_id} api={api} status={status} close={close}/>
    </Sheet>}
    {(panel === 'find' || panel?.section) && panelHost && <Finder host={panelHost} api={api} close={close} visible={visible} scope={panel}
      needDesk={needDesk} focusFile={setFocus} />}
    {connections && createPortal(<Connections api={api} workspace={workspace} status={status}
      models={models} trusted={modelsTrusted} view={connections.view}/>, connections.node)}
    {createPortal(<BiscuitPass api={api} workspace={workspace} status={status} models={models} trusted={modelsTrusted}
      visible={!!passVisible}/>, api.passHost)}
  </>;
}

// The desktop app already owns the single stdio connection. Correlate these
// local queries without inserting them in the chat or keeping key material.
window.createBiscuitStudio = (node, actions) => {
  const root = createRoot(node);
  const waiting = new Map();
  let sequence = 0;
  let state = { workspace: '', needDesk: false, status: {}, models: [], modelsTrusted: undefined, visible: false, panel: null, panelHost: null, passVisible: false };
  const render = () => root.render(<Studio key={state.workspace} api={api} {...state}/>);
  const clients = createClients(desktop, actions.termTheme);
  const api = {
    ...actions, clients, invoke,
    open(panel) {
      if (panel) {
        actions.dismissLayers();
        const panelHost = actions.mountPanel ? actions.mountPanel(panel, () => {
          state = { ...state, panel: null, panelHost: null };
          render();
        }) : null;
        state = { ...state, panel, panelHost };
      } else {
        actions.unmountPanel?.();
        state = { ...state, panel: null, panelHost: null };
      }
      render();
    },
    showConnections(node, view) {
      state = { ...state, connections: node ? { node, view } : null };
      render();
    },
    showPass(visible) {
      state = { ...state, passVisible: !!visible };
      render();
    },
    update(fields) {
      if (state.panel === 'activity' && fields.status && (fields.status.busy ||
        fields.status.activity?.session_id !== state.status.activity?.session_id ||
        fields.status.activity?.task_id !== state.status.activity?.task_id)) {
        actions.unmountPanel?.();
        state = { ...state, panel: null, panelHost: null };
      }
      if ('workspace' in fields && state.workspace !== fields.workspace) {
        for (const request of waiting.values()) request.fail(abort());
        api.deliveryDraft = null;
        clients.reset();
        actions.unmountPanel?.();
        state = { ...state, panel: null, panelHost: null, status: {}, models: [], modelsTrusted: undefined };
      }
      state = { ...state, ...fields };
      render();
    },
    request(op, data, signal, progress, runBudget) {
      const ticket = 'desk-' + ++sequence;
      return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(abort());
        const stop = () => { if (op === 'delivery') actions.send({ op: 'delivery_cancel', ticket }); };
        const cancel = () => { stop(); fail(abort()); };
        const runTimeout = Number.isSafeInteger(runBudget) && runBudget > 540 && runBudget <= 86400
          ? (runBudget + 120) * 1000 : 660000;
        const timer = setTimeout(() => { stop(); fail(Error('等待响应超时，请重试。')); },
          data.action === 'login' ? 660000 : op === 'code_map' ? 22000 :
          op === 'delivery' ? (data.action === 'run' ? runTimeout : 90000) : 45000);
        const finish = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', cancel);
          waiting.delete(ticket);
        };
        const fail = error => { finish(); reject(error); };
        waiting.set(ticket, { op, fail, progress, done: reply => { finish(); resolve(reply); } });
        signal?.addEventListener('abort', cancel, { once: true });
        if (!actions.send({ op, ...data, ticket }, () => fail(Error('连接已断开，请重新打开面板。'))))
          fail(Error('等待工作区连接后再试。'));
      });
    },
    receive(event) {
      const task = waiting.get(event.ticket);
      if (task?.op === 'delivery' && event.kind === 'delivery' && event.progress) {
        task.progress?.({ ...event.progress, ticket: event.ticket });
        return;
      }
      if (task && task.op === event.kind) task.done(event);
    },
    preview({ path, line = 0 }) {
      document.dispatchEvent(new CustomEvent('biscuit:preview', { detail: { path, line } }));
    },
    mention(path, lines = null) {
      const literal = /[\s"':]/.test(path) ? '"' + path + '"' : path;
      const suffix = lines ? ':' + (lines[0] === lines[1] ? lines[0] : lines.join('-')) : '';
      actions.draft('@' + literal + suffix + ' ');
    },
  };
  return api;
};

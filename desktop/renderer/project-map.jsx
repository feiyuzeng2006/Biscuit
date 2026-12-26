import React, { useEffect, useState } from 'react';
import {
  ArrowLeft, ArrowUpRight, AtSign, BookOpen, Braces, ChevronRight, FileCode2, FileSearch,
  FolderOpen, GitBranch, LocateFixed, RefreshCw, Search, TestTubeDiagonal, Unplug,
} from 'lucide-react';

const base = path => path.split(/[\\/]/).filter(Boolean).at(-1) || path;
const format = value => value.toLocaleString('zh-CN');
const slots = n => n < 2 ? [50] : n === 2 ? [36, 64] : [24, 50, 76];

// The compass and its ticks are a registration mark. The paths around it are
// drawn only for actual local imports, with source on the left of each arrow.
function Compass() {
  return <svg className="compass" viewBox="-200 -145 400 290" aria-hidden="true" fill="none">
    <g stroke="currentColor" strokeWidth=".85">
      <circle r="111" strokeDasharray="1 6" opacity=".50"/>
      <circle r="93" opacity=".19"/>
      <circle r="70" opacity=".48" strokeDasharray="2 3"/>
      <circle r="58" opacity=".5"/>
      {Array.from({ length: 64 }, (_, i) =>
        <path key={i} opacity={i % 4 ? .3 : .83} d={'M0 -82v' + (i % 4 ? 3 : 7)}
          transform={'rotate(' + i * 5.625 + ')'}/>)}
      <path d="M-121 0h16M105 0h16M0-122v17M0 105v17" opacity=".55"/>
      <g transform="rotate(-22)">
        <ellipse rx="173" ry="48" opacity=".50"/>
        <ellipse rx="162" ry="43" strokeDasharray="2 5" opacity=".29"/>
        <path d="M-173 0a173 48 0 0 0 173 48" strokeWidth="1.35" opacity=".66"/>
        <circle cx="148" cy="-25" r="5.3" fill="var(--bg)"/>
        <circle cx="148" cy="-25" r="2.5" fill="currentColor"/>
        <circle cx="-130" cy="31.5" r="3.3" fill="currentColor"/>
      </g>
      <g transform="rotate(34)">
        <ellipse rx="140" ry="73" strokeDasharray="3 5" opacity=".36"/>
        <circle cx="118" cy="-39" r="3.6" fill="var(--bg)"/>
      </g>
      <circle cx="-55" cy="-75" r="3.3" fill="var(--bg)"/>
      <path d="M-99 -42v10m-5-5h10M121 79v8m-4-4h8M44-116v8m-4-4h8" opacity=".65"/>
    </g>
    {[[89, -79, 6], [-118, 10, 4], [-82, -62, 3], [94, 53, 3], [-70, 88, 4]].map(([x,y,r]) =>
      <path key={x} transform={'translate(' + x + ',' + y + ') scale(' + r / 6 + ')'}
        fill="currentColor" d="M0-7Q.6-.6 6 0Q.6.6 0 7Q-.6.6-6 0Q-.6-.6 0-7"/>)}
  </svg>;
}

function Edges({ rows, side, highlight }) {
  const source = side === 'in';
  return rows.map((row, index) => {
    const y = slots(rows.length)[index] * 2.8;
    const a = source ? 204 : 616;
    const b = source ? 356 : 464;
    const mid = source ? 292 : 528;
    return <g key={row.path} className={'edge' + (highlight === row.path ? ' emphasis' : '')}>
      <path d={'M' + a + ' ' + y + ' C' + mid + ' ' + y + ' ' + mid + ' 140 ' + b + ' 140'}/>
      <circle cx={a} cy={y} r="3" />
      <path d={source ? 'M219 ' + (y - 4) + 'l4 4-4 4' : 'M597 ' + (y - 4) + 'l4 4-4 4'} />
    </g>;
  });
}

function Neighbours({ rows, side, api, onHover, focusFile }) {
  return <div className={'neighbours ' + side}>
    {rows.map((item, index) => <div key={item.path} className="map-entry"
      style={{ top: slots(rows.length)[index] + '%' }}
      onPointerEnter={() => onHover(item.path)} onPointerLeave={() => onHover(null)}
      onFocus={() => onHover(item.path)} onBlur={() => onHover(null)}>
      <button type="button" title={'打开 ' + item.path} onClick={() =>
        api.preview({ path: item.path, line: side === 'out' ? 0 : item.line })}>
        <FileCode2 size={16}/><span>{base(item.path)}</span>
      </button>
      <button className="recenter" title={'查看 ' + item.path + ' 的关系'} onClick={() => focusFile(item)}>
        <LocateFixed size={15}/>
      </button>
    </div>)}
  </div>;
}

function Orbit({ row, api, focusFile, standalone }) {
  const [hover, setHover] = useState(null);
  const left = row?.users.slice(0, 3) || [];
  const right = row?.imports.slice(0, 3) || [];
  return <div className={'orbit' + (!row ? ' vacant' : '')} role={row ? 'group' : 'img'}
    aria-label={row ? '静态导入关系' : 'Biscuit 犬标'}>
    <div className="plot-grid" aria-hidden="true"/>
    <svg className="wires" viewBox="0 0 820 280" preserveAspectRatio="none" aria-hidden="true">
      <Edges rows={left} side="in" highlight={hover}/>
      <Edges rows={right} side="out" highlight={hover}/>
    </svg>
    <Compass/>
    {!!left.length && <button className="map-heading in" title="查看全部引用"
      onClick={() => api.open({ row, section: 'users' })}>引用它的文件<b>{row.imported}</b><ChevronRight size={13}/></button>}
    {!!right.length && <button className="map-heading out" title="查看全部依赖"
      onClick={() => api.open({ row, section: 'imports' })}>它的依赖<b>{row.dependencies}</b><ChevronRight size={13}/></button>}
    <Neighbours rows={left} side="in" api={api} focusFile={focusFile} onHover={setHover}/>
    <Neighbours rows={right} side="out" api={api} focusFile={focusFile} onHover={setHover}/>
    {row ? <button className="map-core" onClick={() => api.preview(row)}
      title={'打开 ' + row.path} aria-label={'打开 ' + row.path}>
      <span className="seal"><i/></span><span className="core-label">{base(row.path)}</span>
    </button> : <div className="map-core"><span className="seal"><i/></span></div>}
    {standalone && <span className="no-links">未找到本地导入关系</span>}
  </div>;
}

function Locations({ row, result, api, focusFile, reset }) {
  const related = row.tests.length ? row.tests : result.rows.filter(r => r.path !== row.path);
  return <article className="map-locations">
    <header>
      {reset && <button className="chip" title="返回项目概览" onClick={reset}><ArrowLeft size={16}/></button>}
      <button className="map-path" title={row.path} onClick={() => api.preview(row)}>
        <FileCode2 size={17}/><span>{row.path}</span><ArrowUpRight size={13}/>
      </button>
      <button className="map-mention" title={'在任务中引用 ' + row.path} onClick={() => api.mention(row.path)}>
        <AtSign size={14}/>引用文件</button>
    </header>
    <div className="position-columns">
      <div>
        <h3>{row.symbols.length ? <button className="map-heading" title="查看全部符号"
          onClick={() => api.open({ row, section: 'symbols' })}>
          <Braces size={15}/>符号定义<b>{row.count}</b><ChevronRight size={13}/>
        </button> : <><Braces size={15}/>符号定义</>}</h3>
        {row.symbols.slice(0, 3).map(({ name, line }) =>
          <button key={line + name} className="map-location" onClick={() => api.preview({ path: row.path, line })}
            title={row.path + ':' + line}><span>{name}</span><code>L{line}</code></button>)}
        {!row.symbols.length && <button className="map-location" onClick={() => api.preview(row)}>
          <span>查看源文件</span><ArrowUpRight size={13}/></button>}
      </div>
      <div>
        <h3>{row.tests.length ? <button className="map-heading" title="查看全部相关测试"
          onClick={() => api.open({ row, section: 'tests' })}>
          <TestTubeDiagonal size={15}/>相关测试<b>{row.tests.length}</b><ChevronRight size={13}/>
        </button> : <><BookOpen size={15}/>其他源文件</>}</h3>
        {related.slice(0, 3).map(item => <button key={item.path} title={item.path}
          className="map-location" onClick={() => row.tests.length ? api.preview(item) : focusFile(item)}>
          <span>{item.path}</span>{item.hops ? <code>L{item.line}</code> : <ChevronRight size={14}/>}
        </button>)}
        {!related.length && <button className="map-location" onClick={() => api.open('find')}>
          <span>查找代码</span><Search size={14}/></button>}
      </div>
    </div>
  </article>;
}

export function ProjectMap({ api, workspace, needDesk, status, focus, focusFile }) {
  const [home, setHome] = useState(null);
  const [pending, setPending] = useState(false);
  const [tick, setTick] = useState(0);
  const ready = !!status.workspace;
  useEffect(() => {
    if (!ready || !workspace || needDesk) return;
    const controller = new AbortController();
    setPending(true);
    api.request('code_map', { lane: 'home', query: focus?.path || '', symbol: focus?.symbol || '' }, controller.signal).then(result => {
      if (!controller.signal.aborted) setHome(result);
    }, error => {
      if (!controller.signal.aborted) setHome({ error: error.message });
    }).finally(() => { if (!controller.signal.aborted) setPending(false); });
    return () => controller.abort();
  }, [workspace, needDesk, ready, focus, tick, api]);
  const start = !workspace || needDesk;
  let row = start ? null : home?.rows?.[0];
  if (focus && row?.path !== focus.path) row = null;
  const standalone = row && !row.imports.length && !row.users.length;
  const hint = !ready ? '正在连接工作区…' : start ? '打开一个项目文件夹，查看源码和依赖' :
    pending ? '正在本地建立索引…' : home?.error || (focus && !row ? '文件已移动或不在索引中' : '这个文件夹还没有可索引的源文件');
  return <div className="project" data-start={start} data-empty={!row} aria-busy={pending}>
    <div className="project-head">
      <div className="project-title">
        <div><h1 title={workspace}>{start ? '打开项目' : base(workspace)}</h1>
          {!start && home?.branch && <span className="branch" title={home.branch}><GitBranch size={15}/>{home.branch}</span>}
        </div>
        <p role="status">{row ? <>
          <span>{format(home.files)} 个源文件</span><span>{format(home.symbols)} 个符号</span>
          <span>{format(home.links)} 条导入关系</span>
          {home.partial && <span title="大文件或超出资源上限的文件暂未纳入">部分索引</span>}
        </> : hint}</p>
      </div>
      {!start && <div className="project-controls">
        <button className="chip" title="刷新代码索引" disabled={pending}
          onClick={() => setTick(i => i + 1)}><RefreshCw size={15}/></button>
        <button className="open-finder" onClick={() => api.open('find')}>
          <Search size={15}/><span>查找代码</span><kbd>Ctrl P</kbd>
        </button>
      </div>}
    </div>
    <Orbit row={row} api={api} focusFile={focusFile} standalone={standalone}/>
    {row && <Locations row={row} result={home} api={api} focusFile={focusFile}
      reset={focus ? () => focusFile(null) : null}/>}
    {!row && <div className="start-actions">
      {focus && !pending && <button onClick={() => focusFile(null)}><ArrowLeft size={16}/>返回项目</button>}
      <button className="primary" onClick={api.pickDesk}><FolderOpen size={17}/>选择文件夹</button>
      {status.ready ?
        <button onClick={() => document.getElementById('act-files').click()}><FileSearch size={16}/>浏览文件</button> :
        <button onClick={() => api.open('connections')}><Unplug size={16}/>模型与订阅</button>}
    </div>}
  </div>;
}

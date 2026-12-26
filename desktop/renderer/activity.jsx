import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowUpRight, AtSign, ChevronRight, CircleAlert, CircleCheck, CircleDashed, CircleX,
  FileCode2, History, Play, RefreshCw, Settings2, SquareTerminal, X,
} from 'lucide-react';

const outcomes = {
  passed: [CircleCheck, '校验通过'], failed: [CircleX, '校验失败'],
  baseline: [CircleDashed, '仅有修改前基线'], stale: [CircleAlert, '结果已失效'],
  unknown: [CircleAlert, '证据不足'], not_run: [CircleDashed, '未执行校验'],
  environment_blocked: [CircleAlert, '环境受限'], none: [CircleDashed, '未运行校验'],
};
const states = {
  prepared: '已准备', running: '执行中', completed: '已完成', failed: '失败',
  unknown: '待核对', cancelled: '已取消', resolved: '人工核对', serving: '运行中', not_run: '未执行',
};
const tools = { bash: '终端命令', edit_file: '编辑文件', write_file: '写入文件', git: 'Git 操作' };
const time = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

function Outcome({ value, past = false }) {
  const [Icon, label] = outcomes[value] || outcomes.unknown;
  return <span className="outcome" data-state={value}><Icon size={15}/>
    {past && ['passed', 'failed'].includes(value) && '上次'}{label}</span>;
}

export function ActivityLink({ api, status }) {
  const data = status.activity;
  if (!data || (!data.operations && !data.checks)) return null;
  return createPortal(<button type="button" className="activity-link" aria-haspopup="dialog" disabled={status.busy}
    title={status.busy ? '本轮结束后可以查看记录' : '查看任务记录和校验结果'} onClick={() => api.open('activity')}>
    <History size={15}/><b>任务记录</b><span>{data.operations} 项操作</span>
    {!!data.writes && <span>写入 {data.writes} 个文件</span>}
    {data.pending ? <span className="outcome" data-state="unknown"><CircleAlert size={15}/>{data.pending} 项待核对</span> :
      <Outcome value={data.check} past/>}
    <ChevronRight size={15}/>
  </button>, document.getElementById('activity-slot'));
}

function Operations({ data }) {
  return <div className="activity-rows">
    {data.actions.map(row => <div key={row.sequence} className="activity-row">
      <span className="sequence">#{row.sequence}</span>
      <b>{tools[row.name] || row.name}</b>
      {Number.isInteger(row.exit_code) && <code>退出码 {row.exit_code}</code>}
      <span data-state={row.state}>{states[row.state] || '未知'}</span>
    </div>)}
    {data.operations > data.actions.length && <p>仅显示最近 {data.actions.length} 项。</p>}
    {!data.actions.length && <p>暂无需要持久记录的操作。</p>}
  </div>;
}

function Change({ change, initial }) {
  return <details className="write-change" open={initial}>
    <summary>
      <ChevronRight size={14}/>第 {change.sequence} 项操作
      <span className="inserted">+{change.added}</span><span className="removed">−{change.removed}</span>
    </summary>
    <div className="change-code" role="region" aria-label="写入时的代码对比" tabIndex={0}>
      {change.rows.map(([kind, before, after, text], index) =>
        <div key={index} data-kind={kind}>
          <span>{before}</span><span>{after}</span><span>{kind === 'gap' ? '' : kind}</span><code>{text}</code>
        </div>)}
      {!change.rows.length && <p>写入前后文本一致</p>}
    </div>
    {change.clipped && <small>仅展示部分改动</small>}
  </details>;
}

function Checks({ data, setup, rerun, delivery }) {
  return <div className="activity-rows">
    <div className="check-description">
      <p>{data.check === 'stale' ? '会话已恢复或校验条件已改变。重新运行校验可以检查当前代码。' :
        data.checks ? '这里只核对工作区快照和日志。忽略文件、外部服务及运行环境可能发生变化。' :
        data.verify_enabled ? '已配置校验命令，当前任务还没有校验记录。' : '还没有设置校验命令。普通终端命令会记在操作中。'}</p>
      {data.verify_enabled && <button onClick={rerun} disabled={!data.can_run}
        title={data.can_run ? '运行前会再次确认命令' : '检查当前模式和后台任务后再试'}><Play size={15}/>重新运行校验</button>}
      <button onClick={setup}><Settings2 size={15}/>设置校验命令</button>
      <button onClick={delivery}><CircleCheck size={15}/>交付验收</button>
    </div>
    {data.results.map((row, i) => <div className="activity-row" key={i}>
      <SquareTerminal size={16}/>
      <b>{row.category === 'baseline' ? '修改前基线' : row.category === 'manual' ? '手动校验' : '修改后校验'}
        <small>{Number.isFinite(row.ended_at) && Math.abs(row.ended_at) <= 8.64e12 && time.format(row.ended_at * 1000)}
          {Number.isFinite(row.duration) && ' · ' + row.duration.toFixed(2) + ' s'}
          {Number.isInteger(row.exit_code) && ' · 退出码 ' + row.exit_code}</small>
      </b>
      <Outcome value={row.status === 'baseline' ? row.execution : row.status} past={i !== 0}/>
    </div>)}
    {data.checks > data.results.length && <p>仅显示最近 {data.results.length} 次校验。</p>}
  </div>;
}

export function Activity({ api, status, close }) {
  const { session_id, task_id, writes } = status.activity;
  const [tab, setTab] = useState(writes ? 'files' : 'checks');
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  const [pending, setPending] = useState(true);
  useEffect(() => {
    const controller = new AbortController();
    setPending(true);
    setError('');
    api.request('activity', { session_id, task_id }, controller.signal).then(reply => {
      if (controller.signal.aborted) return;
      if (reply.error || reply.data?.task_id !== task_id || reply.data?.session_id !== session_id) {
        setError(reply.error || '当前任务已改变，请关闭后重试。');
      } else setData(reply.data);
    }, reason => {
      if (!controller.signal.aborted) setError(reason.message);
    }).finally(() => { if (!controller.signal.aborted) setPending(false); });
    return () => controller.abort();
  }, [session_id, task_id, tick, api]);
  const leave = action => { close(); requestAnimationFrame(action); };
  const tabs = [['files', '写入文件', 'writes'], ['checks', '校验', 'checks'], ['actions', '操作', 'operations']];
  return <>
    <header><History size={18}/><h2>任务记录</h2>
      <button className="chip" title="重新核对记录" disabled={pending} onClick={() => setTick(tick + 1)}><RefreshCw size={16}/></button>
      <button className="chip" onClick={close} aria-label="关闭" data-initial><X size={18}/></button>
    </header>
    <nav className="finder-sections" aria-label="记录类型">
      {tabs.map(([key, label, total]) => <button key={key} aria-pressed={tab === key}
        onClick={() => setTab(key)}>{label}<span>{(data || status.activity)[total]}</span></button>)}
    </nav>
    <section key={tab} className="activity-content" aria-busy={pending}>
      {error || pending || !data ? <p role="status">{error || '正在核对任务和工作区…'}</p> :
        tab === 'actions' ? <Operations data={data}/> :
        tab === 'checks' ? <Checks data={data} setup={() => leave(api.setupVerify)}
          delivery={() => api.open('delivery')}
          rerun={() => { close(); api.send({ op: 'reverify', session_id, task_id }); }}/> :
        <div className="activity-rows">
          <p>仅记录文件工具完成的写入。对比显示当时的修改，点击文件名可查看当前内容。</p>
          {data.files.map(file => <div key={file.path} className="change-group">
          <div className="activity-row written">
            <button title={'预览 ' + file.path} onClick={() => leave(() => api.preview(file))}>
              <FileCode2 size={17}/><b>{file.path}</b><ArrowUpRight size={14}/></button>
            <small>{file.edits} 次写入</small>
            <button title={'引用 ' + file.path} onClick={() => leave(() => api.mention(file.path))}><AtSign size={15}/></button>
          </div>
          {file.changes?.map((change, index) => <Change key={change.sequence} change={change}
            initial={index === 0 && data.files.length === 1}/>)}
          </div>)}
          {data.files.some(file => (file.changes?.length || 0) < file.edits) &&
            <p>部分写入没有对比。仅在当前窗口保留最近的短文本改动。</p>}
          {data.writes > data.files.length && <p>仅显示最近 {data.files.length} 个文件。</p>}
          {!data.writes && <p>还没有文件写入记录。</p>}
        </div>}
    </section>
    <footer><span>当前任务</span>{!pending && !error && data && <Outcome value={data.check}/>}</footer>
  </>;
}

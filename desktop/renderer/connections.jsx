import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowLeft, ArrowUpRight, Check, ChevronRight, CircleUserRound, CodeXml, KeyRound, LogOut,
  Plus, RefreshCw, SquareTerminal, Trash2, X,
} from 'lucide-react';
import { ClientConsole } from './client-console.jsx';
export { createClients } from './client-console.jsx';

const actions = {
  login: '请在系统浏览器完成登录…', catalog: '正在读取可用模型…', logout: '正在退出…',
  activate: '正在切换…', select: '正在切换…', save: '正在保存…', list: '正在读取本机配置…', remove: '正在移除…',
  plan_models: '正在读取支持工具调用的模型…',
};
const openExternal = (api, url) => api.invoke('open_url', { url });
const usage = 'https://chatgpt.com/settings/usage';

function PlanForm({ plans, save, locked, run, catalogs, clear }) {
  const [plan, setPlan] = useState(Object.keys(plans)[0]);
  const entry = plans[plan];
  const [model, setModel] = useState(entry.examples[0]);
  const models = catalogs[plan];
  const selected = models?.find(item => item.id === model);
  const field = useRef(null);
  function change(event) {
    const next = event.target.value;
    setPlan(next);
    setModel(plans[next].examples[0]);
    clear();
    // Never carry a secret to a different region or provider.
    field.current.value = '';
  }
  return <form className="plan-form" onSubmit={event => {
    event.preventDefault();
    save({ plan, model: model.trim(), key: field.current.value.trim(), name: event.currentTarget.elements.alias.value.trim() });
  }}>
    <h3>编程套餐</h3>
    <p>{entry.note || '使用编程套餐专用密钥。请选择套餐支持的模型和地区。'}</p>
    <label>服务与地区
      <select value={plan} disabled={locked} onChange={change}>
        {Object.entries(plans).map(([id, item]) =>
          <option key={id} value={id}>{item.label}　{item.region}</option>)}
      </select>
    </label>
    <div className="endpoint">{entry.base_url}</div>
    <div className="plan-label"><label htmlFor="plan-model">模型 ID</label>
      {entry.catalog && <button type="button" disabled={locked} onClick={() => run('plan_models', {plan})}>
        <RefreshCw size={13}/>{models ? '刷新模型' : '读取公开目录'}</button>}
    </div>
    <div className="plan-picker">
      <input id="plan-model" autoComplete="off" spellCheck="false" disabled={locked} maxLength={128} value={model}
        onChange={e => setModel(e.target.value)} list="plan-examples" required/>
      <datalist id="plan-examples">{(models ? models.map(item => item.id) : entry.examples)
        .map(id => <option value={id} key={id}/>)}</datalist>
      {models && <small>{models.length} 个模型支持工具调用{selected?.vision && ' · 支持图片'}
        {selected?.limit && ' · 上下文 ' + selected.limit.toLocaleString('zh-CN')}</small>}
    </div>
    <label>套餐密钥
      <input ref={field} autoComplete="off" spellCheck="false" type="password" maxLength={4096} required disabled={locked}
        placeholder={entry.placeholder || '粘贴套餐密钥'} />
    </label>
    <label>配置名称<input autoComplete="off" name="alias" maxLength={200} disabled={locked} placeholder="可选，默认使用套餐和模型名称"/></label>
    <button type="submit" className="primary" disabled={locked}>保存并使用</button>
    <small>密钥保存在本机。保存时不会发送测试请求。</small>
  </form>;
}

function Accounts({ data, api, run, locked, status, confirmId, confirm }) {
  return <div className="accounts">
    <h3>ChatGPT</h3>
    <p>在浏览器登录，用账户可用的 ChatGPT 套餐运行 Biscuit。文件、工具和审批由 Biscuit 管理。</p>
    {data.accounts?.map(row => <section key={row.id}>
      <div className="account-head">
        <CircleUserRound size={20}/>
        <span title={row.label}><b>{row.label}</b><small>{row.connected ? '已登录' : row.consent ? '尚未授权套餐' : '已退出'} · {row.id.slice(0, 8)}</small></span>
        {row.connected ? <>
          <button type="button" className="act" disabled={locked}
            onClick={() => run('catalog', { account: row.id })}>选择模型</button>
          <button className="chip" disabled={locked} title={'退出 ' + row.label}
            onClick={() => confirm(row.id)}><LogOut size={16}/></button>
        </> : <button className="act" disabled={locked} onClick={() => run('login', { account: row.id })}>
          {row.consent ? '启用套餐' : '重新登录'}</button>}
      </div>
      {confirmId === row.id ? <div className="confirm-inline">
        <span>退出此账户并删除本机令牌？</span>
        <button className="act" onClick={() => confirm('')}>取消</button>
        <button className="act btn--danger" disabled={locked} onClick={() => run('logout', { account: row.id })}>退出账户</button>
      </div> : data.account === row.id && row.connected && data.models?.map(model =>
        <button className="catalog-model" disabled={locked} key={model.id} onClick={() =>
          run('activate', { account: row.id, model: model.id })}>
          <span>{model.label}{model.label !== model.id && <small>{model.id}</small>}</span>
          {status.name === 'ChatGPT · ' + model.id + ' · ' + row.id.slice(0, 8) ? <Check size={16}/> : <ChevronRight size={16}/>}
        </button>)}
    </section>)}
    <button className="primary" disabled={locked} onClick={() => run('login')}>
      {data.accounts?.length ? <><Plus size={16}/>添加其他账户</> : 'Continue with ChatGPT'}
    </button>
    <button className="usage-link" onClick={api.usage}>管理用量<ArrowUpRight size={14}/></button>
    <p className="small-note">套餐额度取决于账户权限。用量不足时会停止，不会自动改用按量计费的 API。</p>
  </div>;
}

function Saved({ models, status, api, run, locked, confirm, confirmId, tab }) {
  const entries = models.filter(row => row.plan || row.account);
  return <div className="saved">
    <h3>已保存的模型</h3>
    {!entries.length && <p>选择 ChatGPT 或编程套餐，接入后可以在任务编辑器里切换。</p>}
    {entries.map(row => <div key={row.name}>
      <div className="account-head">
        <span title={row.name}><b>{row.name}</b><small>{row.account_label || row.base_url}</small></span>
        {!row.has_key ?
          <button className="act" onClick={() => tab('chatgpt')}>登录</button> :
          status.name === row.name ? <span className="using"><Check size={14}/>使用中</span> :
          <button className="act" disabled={locked} onClick={() => run('select', { name: row.name })}>使用</button>}
        <button className="chip" disabled={locked} title={'移除 ' + row.name}
          onClick={() => confirm(row.name)}><Trash2 size={15}/></button>
      </div>
      {confirmId === row.name && <div className="confirm-inline">
        <span>从本机移除配置？原会话需要相同名称的模型才能恢复。</span>
        <button className="act" onClick={() => confirm('')}>取消</button>
        <button className="act btn--danger" disabled={locked} onClick={() => run('remove', { name: row.name })}>移除</button>
      </div>}
    </div>)}
    <button className="provider-row" onClick={api.openModelSetup}>
      <KeyRound size={16}/>管理 API 和本地模型<ChevronRight size={15}/>
    </button>
  </div>;
}

export function Connections({ api, status, workspace, models, close }) {
  const [view, setView] = useState('chatgpt');
  const [data, setData] = useState({});
  const [active, setActive] = useState('');
  const [problem, setProblem] = useState('');
  const [note, setNote] = useState('');
  const [clients, setClients] = useState([]);
  const [catalogs, setCatalogs] = useState({});
  const [client, setClient] = useState(null);
  const [launch, setLaunch] = useState(null);
  const [confirmId, confirm] = useState('');
  const controller = useRef(null);
  const area = useRef(null);
  const locked = !!active || !!status.busy;
  function refreshClients() {
    setLaunch(null);
    api.invoke('client_list').then(setClients).catch(() => setProblem('暂时无法读取本机客户端。'));
  }
  function cancel() {
    if (controller.current?.login) api.send({ op: 'subscription', action: 'cancel' });
    controller.current?.abort();
    controller.current = null;
    setActive('');
  }
  async function run(action, fields = {}) {
    if (controller.current) return;
    const task = new AbortController();
    task.login = action === 'login';
    controller.current = task;
    setActive(action);
    confirm('');
    setProblem('');
    setNote('');
    try {
      const reply = await api.request('subscription', { action, ...fields }, task.signal);
      if (task.signal.aborted) return;
      if (reply.active) return close();
      if (reply.error) {
        if (action === 'login' || action === 'catalog') {
          const list = await api.request('subscription', { action: 'list' }, task.signal);
          if (!list.error) setData(list);
        }
        setProblem(reply.error);
      } else if (action === 'plan_models') {
        setCatalogs(current => ({ ...current, [fields.plan]: reply.models }));
      } else if (action === 'remove') {
        setNote('已从本机移除配置。');
      } else {
        setData(reply);
        if (action === 'logout') setNote(reply.revoked ? '已退出该账户。' : '本机令牌已删除。未能确认远程撤销，请到 ChatGPT 检查授权。');
      }
    } catch (error) {
      if (!task.signal.aborted) setProblem(error.message);
    } finally {
      if (controller.current === task) { controller.current = null; setActive(''); }
    }
  }
  useEffect(() => {
    api.send({ op: 'models' });
    refreshClients();
    run('list');
    return () => {
      if (controller.current?.login) api.send({ op: 'subscription', action: 'cancel' });
      controller.current?.abort();
    };
  }, [api]);
  useLayoutEffect(() => { area.current?.scrollTo(0, 0); }, [view]);
  useLayoutEffect(() => {
    if (problem || note) area.current?.querySelector('.provider-warning, .connection-progress')?.scrollIntoView({ block: 'nearest' });
  }, [problem, note]);
  const tab = next => {
    setView(next);
    setLaunch(null);
    setNote('');
    setProblem('');
    confirm('');
  };
  const setup = () => { close(); requestAnimationFrame(() => api.openModelSetup()); };
  const nav = [
    ['chatgpt', CircleUserRound, 'ChatGPT'],
    ['plans', CodeXml, '编程套餐'],
    ['saved', KeyRound, '已保存的模型'],
    ['clients', SquareTerminal, '官方客户端'],
  ];
  return <div className={'connection-body' + (client ? ' console' : '')}>
    <header>{client && <button className="chip" title="返回客户端列表" onClick={() => {
      setClient(null); refreshClients();
    }}><ArrowLeft size={17}/></button>}
      <h2>{client ? client.name : '模型与订阅'}</h2>
      {client && <small>独立终端</small>}
      <button className="chip" title={client ? '收起终端' : '关闭'} aria-label="关闭" onClick={close}><X size={18}/></button>
    </header>
    {client ? <ClientConsole client={client} workspace={workspace} pool={api.clients} /> : <div className="connection-content">
      <nav aria-label="连接方式">
        {nav.map(([key, Icon, label]) =>
          <button key={key} disabled={!!active && active !== 'list'} aria-pressed={view === key}
            onClick={() => tab(key)}><Icon size={16}/>{label}</button>)}
        <button className="add-api" disabled={!!active && active !== 'list'} onClick={setup}>
          <Plus size={16}/>添加 API 模型</button>
      </nav>
      <div className="connection-detail" ref={area}>
        {view === 'chatgpt' && <Accounts {...{ data, run, locked, status, confirmId, confirm }}
          api={{ usage: () => openExternal(api, usage).catch(() => setProblem('无法打开用量页面。')) }}/>}
        {view === 'plans' && (data.plans ?
          <PlanForm plans={data.plans} save={fields => run('save', fields)} locked={locked}
            run={run} catalogs={catalogs} clear={() => setProblem('')}/> :
          !active && <button className="act" onClick={() => run('list')}>重新读取套餐</button>)}
        {view === 'saved' && <Saved {...{ models, status, run, locked, confirm, confirmId, tab }}
          api={{ openModelSetup: setup }}/>}
        {view === 'clients' && <div className="client-list">
          <h3>官方客户端<button className="chip" title="重新检测" onClick={refreshClients}><RefreshCw size={15}/></button></h3>
          <p>在当前项目的独立终端里运行。登录、计费和授权由各客户端处理，Biscuit 的权限设置仅适用于当前助手。</p>
          {launch ? <div className="client-choice">
            <button className="act" onClick={() => setLaunch(null)}><ArrowLeft size={16}/>返回列表</button>
            <h4>启动 {launch.name}</h4>
            <p>检测到启动 Biscuit 时设置的登录或 API 环境变量。选择如何启动这一次终端，客户端自己的配置文件仍然生效。</p>
            <button className="provider-row" onClick={() => setClient(launch)}>
              <CircleUserRound size={19}/><span>使用本机配置<small>忽略已识别的登录和接口环境变量</small></span>
              <ChevronRight size={16}/>
            </button>
            <button className="provider-row" onClick={() => setClient({ ...launch, inherit: true })}>
              <KeyRound size={19}/><span>沿用环境变量<small>传入此客户端的相关设置，可能产生 API 费用</small></span>
              <ChevronRight size={16}/>
            </button>
          </div> : clients.map(item => <button key={item.id} className="provider-row" onClick={() => {
            if (item.installed && !item.running && item.hasOverrides) setLaunch(item);
            else if (item.installed) setClient(item);
            else openExternal(api, item.docs).catch(() => setProblem('无法打开官方安装说明。'));
          }}>
            <SquareTerminal size={19}/>
            <span>{item.name}<small>{item.vendor}</small></span>
            <span>{item.running ? '回到终端' : item.installed ? '启动' : '安装说明'}</span>
            {item.installed ? <ChevronRight size={16}/> : <ArrowUpRight size={15}/>}
          </button>)}
          <p className="small-note">切换项目或退出 Biscuit 时，这些客户端也会结束。</p>
        </div>}
        {problem && <p className="provider-warning" role="alert">{problem}</p>}
        {(active || note || status.busy) && <p className="connection-progress" role="status">
          {actions[active] || note || '当前任务结束后即可更改模型。'}
          {active === 'login' && <button className="act" onClick={cancel}>取消登录</button>}
        </p>}
      </div>
    </div>}
  </div>;
}

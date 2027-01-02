import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowLeft, ArrowUpRight, Check, ChevronRight, CircleUserRound, CodeXml, KeyRound, LogOut,
  Plus, RefreshCw, SquareTerminal, Trash2,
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
    const name = event.currentTarget.elements.alias.value.trim();
    save({ plan, model: model.trim(), key: field.current.value.trim(), name }).then(result => {
      if (result?.active && field.current) field.current.value = '';
    });
  }}>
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

const sources = [
  ['plans', '国内编程套餐'],
  ['chatgpt', 'ChatGPT 账户'], ['custom', '自定义 API'],
];

function ModelEditor({ api, name, locked, close }) {
  const host = useRef(null);
  const closeRef = useRef(close);
  closeRef.current = close;
  useLayoutEffect(() => api.mountModelForm(host.current, name, () => closeRef.current?.()), [api, name]);
  return <fieldset className="model-editor" ref={host} disabled={locked} aria-label={name ? '编辑模型' : '自定义 API'}/>;
}

function Saved({ models, api, run, locked, trusted, confirm, confirmId, chooseSource }) {
  const [editing, edit] = useState(null);
  const editButton = useRef(null);
  function closeEditor() {
    edit(null);
    editButton.current?.focus();
  }
  return <section className="saved" aria-labelledby="saved-models-title">
    <h2 id="saved-models-title" tabIndex={-1}>我的模型</h2>
    {!models.length && <p>{trusted === undefined ? '正在读取模型…' : '从下方选择一个来源添加模型。'}</p>}
    {models.map(row => {
      const custom = !row.plan && !row.account && row.kind !== 'chatgpt';
      const detail = row.account_label || (row.model !== row.name ? row.model : '');
      return <div className="saved-row" key={row.name}>
        <div className="account-head">
          <span title={row.name}><b>{row.name}</b><small>{api.modelSource(row)}{detail && ' · ' + detail}</small></span>
          {row.using ? <span className="using"><Check size={14}/>使用中</span> :
            !row.has_key && row.kind === 'chatgpt' ?
            <button type="button" className="act" disabled={locked} onClick={() => chooseSource('chatgpt', true)}>登录</button> :
            <button type="button" className="act" disabled={locked || !row.has_key}
              onClick={() => run('select', { name: row.name })}>使用</button>}
          {custom && <button type="button" className="act" disabled={locked} aria-label={'编辑模型 ' + row.name}
            aria-expanded={editing === row.name} onClick={event => {
              editButton.current = event.currentTarget;
              confirm('');
              edit(editing === row.name ? null : row.name);
            }}>编辑</button>}
          <button type="button" className="act" disabled={locked} title={'移除 ' + row.name} aria-label={'移除 ' + row.name}
            aria-expanded={confirmId === row.name} onClick={event => {
              const trigger = event.currentTarget;
              edit(null);
              confirm(row.name);
              requestAnimationFrame(() => trigger.closest('.saved-row').querySelector('.confirm-inline button')?.focus());
            }}>移除</button>
        </div>
        {editing === row.name && <ModelEditor api={api} name={row.name} locked={locked} close={closeEditor}/>}
        {confirmId === row.name && <div className="confirm-inline">
          <span>移除「{row.name}」？恢复原会话时需要同名配置。</span>
          <button type="button" className="act" onClick={event => {
            event.currentTarget.closest('.saved-row').querySelector('[aria-expanded="true"]')?.focus();
            confirm('');
          }}>取消</button>
          <button type="button" className="act btn--danger" disabled={locked} onClick={async event => {
            const heading = event.currentTarget.closest('.saved').querySelector('h2');
            heading.focus();
            await run('remove', { name: row.name });
          }}>确认移除</button>
        </div>}
      </div>;
    })}
  </section>;
}

function SourceSwitcher({ selected, onChange }) {
  return <div className="model-sources" role="tablist" aria-label="模型来源" onKeyDown={event => {
    const tabs = [...event.currentTarget.querySelectorAll('[role="tab"]')];
    const index = tabs.indexOf(event.target);
    if (index < 0) return;
    const next = { ArrowLeft: (index + tabs.length - 1) % tabs.length, ArrowRight: (index + 1) % tabs.length,
      Home: 0, End: tabs.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    tabs[next].click();
    tabs[next].focus();
  }}>
    {sources.map(([id, name]) => <button key={id} id={'model-source-' + id} className="act"
      type="button" role="tab" tabIndex={selected === id ? 0 : -1}
      aria-selected={selected === id} aria-controls="model-source-panel" onClick={() => onChange(id)}>{name}</button>)}
  </div>;
}

export function Connections({ api, status, workspace, models, trusted, view }) {
  const [data, setData] = useState({});
  const [active, setActive] = useState('');
  const [problem, setProblem] = useState('');
  const [note, setNote] = useState('');
  const [clients, setClients] = useState([]);
  const [catalogs, setCatalogs] = useState({});
  const [client, setClient] = useState(null);
  const [launch, setLaunch] = useState(null);
  const [confirmId, confirm] = useState('');
  const [source, setSource] = useState('plans');
  const controller = useRef(null);
  const area = useRef(null);
  const locked = !!active || !!status.busy || trusted !== true;
  function chooseSource(next, focus = false) {
    if (next !== source) {
      if (controller.current?.login) cancel();
      setSource(next);
      confirm('');
      setProblem('');
      setNote('');
    }
    if (focus) requestAnimationFrame(() => area.current?.querySelector('#model-source-' + next)?.focus());
  }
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
      if (reply.active) {
        setNote('已切换模型。');
      } else if (reply.error) {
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
      return reply.error ? undefined : reply;
    } catch (error) {
      if (!task.signal.aborted) setProblem(error.message);
    } finally {
      if (controller.current === task) { controller.current = null; setActive(''); }
    }
  }
  useEffect(() => {
    api.send({ op: 'models' });
    if (trusted === true) run('list');
    return () => {
      if (controller.current?.login) api.send({ op: 'subscription', action: 'cancel' });
      controller.current?.abort();
      controller.current = null;
    };
  }, [api, trusted]);
  useLayoutEffect(() => {
    area.current?.closest('.shelf__pane, .cmd-sheet__pane')?.scrollTo(0, 0);
    if (controller.current?.login) cancel();
    setClient(null);
    setLaunch(null);
    setNote('');
    setProblem('');
    confirm('');
    if (view === 'clients') refreshClients();
    else setSource('plans');
  }, [view]);
  return <div ref={area}>
    {client ? <div className="settings-console" onKeyDown={event => {
      if (event.key === 'Escape') event.stopPropagation();
    }}>
      <header>
        <button className="chip" title="返回客户端列表" aria-label="返回客户端列表" onClick={() => {
          setClient(null); refreshClients();
        }}><ArrowLeft size={17}/></button>
        <h2>{client.name}</h2>
        <button className="act" title="收起终端" onClick={() => {
          setClient(null); refreshClients();
        }}>收起终端</button>
      </header>
      <ClientConsole client={client} workspace={workspace} pool={api.clients}/>
    </div> : <>
        {view === 'hub' && <>
          <Saved {...{ models, api, run, locked, trusted, confirm, confirmId, chooseSource }}/>
          <section className="add-model" aria-labelledby="add-model-title">
            <h2 id="add-model-title">添加模型 / 接入服务</h2>
            {trusted === false && <p className="provider-warning">请在桌面应用中连接服务或修改密钥。</p>}
            <button type="button" className="act pass-settings-link" onClick={api.openBiscuitPass}>
              Biscuit 订阅<ChevronRight size={15}/>
            </button>
            <SourceSwitcher selected={source} onChange={chooseSource}/>
            <div id="model-source-panel" role="tabpanel" aria-labelledby={'model-source-' + source}>
              {source === 'chatgpt' && <Accounts {...{ data, run, locked, status, confirmId, confirm }}
                api={{ usage: () => openExternal(api, usage).catch(() => setProblem('无法打开用量页面。')) }}/>}
              {source === 'plans' && (data.plans ?
                <PlanForm plans={data.plans} save={fields => run('save', fields)} locked={locked}
                  run={run} catalogs={catalogs} clear={() => setProblem('')}/> :
                trusted && !active && <button className="act" onClick={() => run('list')}>重新读取套餐</button>)}
              {source === 'custom' && trusted && <ModelEditor api={api} name="" locked={locked}/>}
            </div>
          </section>
        </>}
        {view === 'clients' && <div className="client-list">
          <h2>官方客户端<button className="chip" title="重新检测" aria-label="重新检测" onClick={refreshClients}><RefreshCw size={15}/></button></h2>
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
    </>}
  </div>;
}

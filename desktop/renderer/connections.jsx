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
  gateway_models: '正在读取网关目录和额度…', gateway_activate: '正在启用模型…',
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
  ['gateway', 'Biscuit 订阅'], ['plans', '国内编程套餐'],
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

const gatewayPreference = 'biscuit-gateway-url';
const pendingGatewayOrder = 'biscuit-gateway-pending-order';
const defaultGateway = 'https://api.feiyuz123.com/v1';
const passSiteUrl = 'https://biscuit.feiyuz123.com/pass';
function lastGateway() {
  try { return localStorage.getItem(gatewayPreference) || defaultGateway; } catch { return defaultGateway; }
}

const usd = new Intl.NumberFormat('zh-CN', {
  style: 'currency', currency: 'USD', currencyDisplay: 'narrowSymbol', maximumFractionDigits: 9,
});
const quotaStatus = { active: '有效', expired: '已到期', revoked: '已吊销', exhausted: '额度已用完' };
const passTiers = [
  { plan_key: 'starter', price_usd: 2.9, cny: 19, limit_usd: 2, days: 30 },
  { plan_key: 'pro', price_usd: 7.4, cny: 49, limit_usd: 5.3, days: 30 },
  { plan_key: 'max', price_usd: 15, cny: 99, limit_usd: 11, days: 30 },
];
const terminalClaimErrors = new Set([
  '没有找到付款订单，或领取凭据无效。', '订单领取凭据格式不正确。', 'Biscuit 网关返回的领取状态不正确。',
]);

function validatePendingOrder(data) {
  if (!data || typeof data !== 'object') return;
  const { base_url, order_id, claim_secret, plan_key, provider, checkout_url, expires_at } = data;
  const expires = typeof expires_at === 'string' ? Date.parse(expires_at) : NaN;
  if (!passTiers.some(plan => plan.plan_key === plan_key) ||
      typeof order_id !== 'string' || order_id.length !== 36 || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(order_id) ||
      typeof claim_secret !== 'string' || claim_secret.length !== 64 || !/^[a-f0-9]{64}$/.test(claim_secret) ||
      !Number.isFinite(expires) || expires <= Date.now() ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(expires_at) ||
      typeof base_url !== 'string' || base_url.length > 2048 || /[\s\\?#\x00-\x1f\x7f]/.test(base_url) ||
      typeof checkout_url !== 'string' || checkout_url.length > 8192 || /[\s\\\x00-\x1f\x7f]/.test(checkout_url)) return;
  const decodedCheckout = decodeURIComponent(checkout_url).toLowerCase();
  if (base_url.toLowerCase().includes(claim_secret) || /biscuit_[a-f0-9]{64}/i.test(base_url) ||
      decodedCheckout.includes(claim_secret) || decodedCheckout.includes('claim_secret') || /biscuit_[a-f0-9]{64}/.test(decodedCheckout)) return;
  const hosts = provider === 'afdian' ? ['afdian.com'] :
    provider === 'creem' ? ['creem.io', 'www.creem.io', 'checkout.creem.io'] : [];
  if (!hosts.includes(/^https:\/\/([^/?#]+)/.exec(checkout_url)?.[1])) return;
  const base = new URL(base_url);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname);
  const validHost = base.hostname.startsWith('[') || (base.hostname.length <= 253 &&
    base.hostname.replace(/\.$/, '').split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)));
  if ((base.protocol !== 'https:' && !(base.protocol === 'http:' && loopback)) || base.port === '0' ||
      !validHost ||
      !/^(?:\/[A-Za-z0-9_~-]+)*\/v1$/.test(base.pathname) ||
      !/^https?:\/\/(?:\[[a-f0-9:]+\]|[a-z0-9.-]+)(?::\d+)?(?:\/[A-Za-z0-9_~-]+)*\/v1$/i.test(base_url)) return;
  return { base_url, order_id, claim_secret, plan_key, provider, checkout_url, expires_at };
}

function clearPendingOrder(raw) {
  try {
    if (typeof raw === 'string' && localStorage.getItem(pendingGatewayOrder) === raw) localStorage.removeItem(pendingGatewayOrder);
  } catch { /* Storage may be unavailable. */ }
}

function readPendingOrder() {
  let raw;
  try {
    raw = localStorage.getItem(pendingGatewayOrder);
    if (raw === null) return;
    const data = JSON.parse(raw);
    const order = validatePendingOrder(data);
    if (order && Object.keys(data).length === Object.keys(order).length) return { order, raw };
  } catch { /* Remove malformed data below. */ }
  clearPendingOrder(raw);
}

// The backend can finish a claim after Settings closes. Keep its one-time reply
// in renderer memory until the next Gateway mount can display it.
const gatewayClaims = new WeakMap();
function claimGatewayOrder(api, pending) {
  const previous = gatewayClaims.get(api);
  if (previous?.order === pending.order) return previous.promise;
  const { base_url, order_id, claim_secret } = pending.order;
  const claim = { order: pending.order, raw: pending.raw };
  claim.promise = api.request('subscription', { action: 'gateway_order_claim', base_url, order_id, claim_secret })
    .catch(() => null).then(result => {
      if (gatewayClaims.get(api) === claim) {
        if (result?.status === 'claimed' || result?.status === 'expired' || terminalClaimErrors.has(result?.error)) {
          clearPendingOrder(claim.raw);
          claim.complete = true;
        } else gatewayClaims.delete(api);
      }
      return result;
    });
  gatewayClaims.set(api, claim);
  return claim.promise;
}
const tierTitle = key => key[0].toUpperCase() + key.slice(1);
function planPriceLabel(plan) {
  if (Number.isFinite(plan?.usd_cents)) return '$' + (plan.usd_cents / 100).toFixed(2);
  if (Number.isFinite(plan?.price_usd)) return '$' + plan.price_usd.toFixed(2);
  const fallback = passTiers.find(row => row.plan_key === plan?.plan_key);
  if (fallback) return '$' + fallback.price_usd.toFixed(2);
  return plan?.cny != null ? '¥' + plan.cny : '';
}

function PassReveal({ pass, dismiss, start }) {
  const dialog = useRef(null);
  const flipper = useRef(null);
  const [copied, setCopied] = useState('');
  const [flipped, setFlipped] = useState(false);
  const tier = passTiers.find(row => row.plan_key === pass.plan_key);
  const amount = '$' + Number(pass.limit_usd ?? tier?.limit_usd ?? 0).toFixed(2);
  useLayoutEffect(() => { dialog.current.showModal(); }, []);

  function flip() {
    // Release the entrance animation before the transition, even on an early first click.
    flipper.current.classList.remove('is-entering');
    void flipper.current.offsetWidth;
    setFlipped(value => !value);
  }

  return <dialog ref={dialog} className="pass-reveal" aria-label="Biscuit Pass 已领取"
    onClose={dismiss} onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation(); }}>
    <button type="button" className="pass-card" data-tier={tier?.plan_key ?? 'starter'}
      aria-description="点击翻转卡片" aria-pressed={flipped} onClick={flip}>
      <span ref={flipper} className="pass-card__turn is-entering" data-flipped={flipped}
        onAnimationEnd={event => {
          if (event.animationName === 'pass-card-reveal') flipper.current.classList.remove('is-entering');
        }}>
        <span className="pass-card__face">
          <span className="pass-card__dog pass-card__watermark"/>
          <span className="pass-card__head">
            <span className="pass-card__brand"><span className="pass-card__dog"/>Biscuit Pass</span>
            <span className="pass-card__tier">{tier?.plan_key.toUpperCase() ?? 'PASS'}</span>
          </span>
          <span className="pass-card__balance">
            <span>{amount}</span>
            {tier && <span>{planPriceLabel(pass)} · {pass.days ?? tier.days}d</span>}
          </span>
          <span className="pass-card__models">DeepSeek · Kimi · GLM · Qwen · MiniMax · Grok</span>
        </span>
        <span className="pass-card__face pass-card__back"><span className="pass-card__dog"/></span>
      </span>
    </button>
    <div className="pass-reveal__actions">
      <button type="button" className="act" onClick={async () => {
        try { await navigator.clipboard.writeText(pass.token); setCopied('已复制'); }
        catch { setCopied('复制失败，请重试'); }
      }}>{copied || '复制备份兑换码'}</button>
      <button type="button" className="primary" onClick={start}>开始使用</button>
    </div>
  </dialog>;
}

function Gateway({ api, models, run, locked, trusted, close, onProblem }) {
  const saved = models.filter(row => row.plan === 'biscuit-gateway');
  const [base, setBase] = useState(lastGateway);
  const [source, setSource] = useState(null);
  const token = useRef(null);
  const [activated, setActivated] = useState(false);
  const [reply, setReply] = useState(null);
  const [filter, setFilter] = useState('');
  const [offer, setOffer] = useState(null);
  const [tier, setTier] = useState('pro');
  const [checkoutStatus, setCheckoutStatus] = useState('');
  const [checkoutUrl, setCheckoutUrl] = useState('');
  const [reveal, setReveal] = useState(null);
  const checkout = useRef(null);
  const savedSource = source === null
    ? saved.find(row => row.base_url === base && row.using) || saved.find(row => row.base_url === base)
      || saved.find(row => row.using) || saved[0] || null
    : saved.find(row => row.name === source);
  const fields = () => savedSource ? { source: savedSource.name } : { base_url: base.trim(), key: token.current.value.trim() };
  function clear() { setReply(null); setActivated(false); setFilter(''); }
  const quota = reply?.quota;
  const query = filter.trim().toLowerCase();
  const visibleModels = reply?.models?.length
    ? (query ? reply.models.filter(m => m.id.toLowerCase().includes(query) || m.label.toLowerCase().includes(query)) : reply.models)
    : [];
  const checkoutBase = (savedSource?.base_url || base).trim();
  const offerCurrent = offer?.input === checkoutBase ? offer : null;
  const checkoutEnabled = offerCurrent?.checkout_enabled;
  const tiers = offerCurrent?.plans || passTiers;

  useEffect(() => {
    if (!trusted || !checkoutBase) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      api.request('subscription', { action: 'gateway_plans', base_url: checkoutBase }, controller.signal)
        .then(result => {
          if (controller.signal.aborted) return;
          setOffer(result.error ? { input: checkoutBase } : { ...result, input: checkoutBase });
          if (result.checkout_enabled && !checkout.current) {
            setTier(current => result.plans.find(plan => plan.plan_key === current && plan.checkout_available)?.plan_key ??
              result.plans.find(plan => plan.checkout_available)?.plan_key ?? current);
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) setOffer({ input: checkoutBase });
        });
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [api, checkoutBase, trusted]);

  function suspendCheckout() {
    const task = checkout.current;
    if (!task) return;
    checkout.current = null;
    clearTimeout(task.timer);
    clearTimeout(task.expiryTimer);
    task.controller.abort();
    return task;
  }

  function finishCheckout(problem) {
    const task = suspendCheckout();
    clearPendingOrder(task?.raw);
    if (task?.order && gatewayClaims.get(api)?.order === task.order) gatewayClaims.delete(api);
    setCheckoutStatus('');
    setCheckoutUrl('');
    if (problem) onProblem(problem);
  }

  function pollOrder(task, message) {
    const { controller, order } = task;
    const expires = Date.parse(order.expires_at);
    const expire = () => finishCheckout('付款订单已过期，请重新发起订阅。');
    setCheckoutUrl(order.checkout_url);
    setCheckoutStatus(message);
    function scheduleExpiry() {
      const remaining = expires - Date.now();
      if (remaining <= 0) return expire();
      task.expiryTimer = setTimeout(scheduleExpiry, Math.min(2_147_483_647, remaining));
    }
    async function poll() {
      if (controller.signal.aborted) return;
      const result = await claimGatewayOrder(api, task);
      if (controller.signal.aborted) return;
      if (result?.status === 'claimed') {
        finishCheckout();
        if (!result.token) return onProblem('此订单的兑换码已领取。');
        if (result.active) {
          setSource(result.active);
          setActivated(true);
          setReply({ base_url: result.base_url, quota: result.quota, models: result.models });
          setBase(result.base_url);
          if (token.current) token.current.value = '';
          try { localStorage.setItem(gatewayPreference, result.base_url); } catch { /* Session only. */ }
        }
        if (result.activation_error) onProblem(result.activation_error);
        setReveal({ ...result, plan_key: order.plan_key });
        return;
      }
      if (result?.status === 'expired') return expire();
      if (terminalClaimErrors.has(result?.error)) return finishCheckout(result.error);
      setCheckoutStatus(result?.status === 'pending' ? '等待付款确认…' : '正在重试确认付款…');
      task.timer = setTimeout(poll, 3000);
    }
    if (!gatewayClaims.get(api)?.complete) scheduleExpiry();
    void poll();
  }

  useEffect(() => {
    const saved = readPendingOrder();
    if (!trusted) return;
    const claim = gatewayClaims.get(api);
    const pending = claim && (!saved || claim.raw === saved.raw) ? claim : saved;
    if (pending) {
      const { order, raw } = pending;
      setBase(order.base_url);
      setSource('');
      setTier(order.plan_key);
      const task = { order, raw, controller: new AbortController() };
      checkout.current = task;
      pollOrder(task, '正在确认上次付款订单…');
    }
    return () => { suspendCheckout(); };
  }, [api, trusted]);

  const reopenPayment = url => openExternal(api, url).catch(() => onProblem('无法打开付款页面，请重试。'));

  async function beginCheckout() {
    if (checkout.current) return;
    onProblem('');
    if (!checkoutEnabled) {
      await openExternal(api, passSiteUrl).catch(() => onProblem('无法打开 Biscuit Pass 页面。'));
      return;
    }
    const controller = new AbortController();
    const task = { controller, timer: 0 };
    checkout.current = task;
    setCheckoutStatus('正在打开付款页面…');
    const request = (action, data) => api.request('subscription', { action, ...data }, controller.signal);
    try {
      const result = await request('gateway_order_create', { base_url: checkoutBase, plan_key: tier });
      if (controller.signal.aborted) return;
      if (result.error) return finishCheckout(result.error);
      const order = validatePendingOrder(result);
      if (order?.plan_key !== tier || order.base_url !== offerCurrent.base_url) throw new Error();
      const raw = JSON.stringify(order);
      try { localStorage.setItem(pendingGatewayOrder, raw); task.raw = raw; } catch { /* Continue in this panel. */ }
      task.order = order;
      void reopenPayment(order.checkout_url);
      pollOrder(task, '等待付款确认…');
    } catch {
      if (!controller.signal.aborted) {
        finishCheckout('无法打开付款页面，请重试。');
      }
    }
  }

  return <>
    <div className="pass-checkout">
      <div className="pass-checkout__tiers" role="group" aria-label="Biscuit Pass 套餐">
        {tiers.map(plan => <button type="button" key={plan.plan_key} aria-pressed={tier === plan.plan_key}
          disabled={locked || !!checkoutStatus || (checkoutEnabled && !plan.checkout_available)}
          onClick={() => setTier(plan.plan_key)}>{tierTitle(plan.plan_key)} {planPriceLabel(plan)}</button>)}
      </div>
      {checkoutStatus ? <div className="pass-checkout__waiting">
        <span role="status">{checkoutStatus}</span>
        {checkoutUrl && <button type="button" className="act" onClick={() => reopenPayment(checkoutUrl)}>打开付款页面</button>}
        <button type="button" className="act" onClick={() => finishCheckout()}>取消</button>
      </div> : <button type="button" className="act pass-checkout__start"
        disabled={locked || !offerCurrent || (checkoutEnabled && !tiers.some(plan => plan.plan_key === tier && plan.checkout_available))}
        onClick={beginCheckout}>立即订阅<ArrowUpRight size={14}/></button>}
    </div>
    <form className="plan-form" onSubmit={async event => {
      event.preventDefault();
      clear();
      const connection = fields();
      if (!savedSource) setSource('');
      const result = await run('gateway_models', connection);
      if (result) {
        setReply(result);
        setBase(result.base_url);
        try { localStorage.setItem(gatewayPreference, result.base_url); } catch { /* Session only. */ }
      }
    }}>
      <p>粘贴 Biscuit Pass 兑换码即可共用 DeepSeek、Kimi、GLM、Qwen、MiniMax、Grok 全系模型。</p>
      {!!saved.length && <label>订阅配置
        <select aria-label="订阅配置" value={savedSource?.name || ''} disabled={locked} onChange={event => {
          setSource(event.target.value); token.current.value = ''; clear();
        }}>
          <option value="">使用新的订阅 Token</option>
          {saved.map(row => <option key={row.name}>{row.name}</option>)}
        </select>
      </label>}
      <label>订阅 Token
        <input id="gateway-token" ref={token} type="password" autoComplete="off" spellCheck="false" maxLength={4096}
          required={!savedSource} readOnly={!!savedSource}
          placeholder={savedSource ? '已保存在本机' : '粘贴订阅 Token（biscuit_...）'}
          disabled={locked} onChange={clear}/>
      </label>
      <label>网关地址
        <input type="url" autoComplete="off" spellCheck="false" required maxLength={2048}
          placeholder={defaultGateway} value={savedSource?.base_url || base}
          disabled={locked} readOnly={!!savedSource}
          onChange={event => { setBase(event.target.value); token.current.value = ''; clear(); }}/>
      </label>
      <div className="gateway-actions">
        <button className="primary" disabled={locked} type="submit"><RefreshCw size={14}/>读取模型与额度</button>
        <button type="button" className="usage-link" onClick={() =>
          openExternal(api, passSiteUrl).catch(() => onProblem?.('无法打开 Biscuit Pass 页面。'))
        }>了解 Biscuit Pass<ArrowUpRight size={14}/></button>
      </div>
    </form>
    {quota && <dl className="gateway-quota" aria-label="订阅额度">
      <div><dt>套餐</dt><dd>{quota.plan}</dd></div>
      <div><dt>剩余额度 (USD)</dt><dd>{usd.format(quota.remaining_usd)} / {usd.format(quota.limit_usd)}</dd></div>
      <div><dt>状态</dt><dd>{quotaStatus[quota.status]}</dd></div>
      <div><dt>到期时间</dt><dd><time dateTime={quota.expires_at}>{new Date(quota.expires_at).toLocaleString('zh-CN')}</time></dd></div>
    </dl>}
    {reply?.models?.length ? <>
      {reply.models.length > 8 && <input className="gateway-filter" type="search" aria-label="筛选网关模型"
        placeholder={`搜索 ${reply.models.length} 个可用模型（如 glm-5.4 / deepseek / qwen4 / kimi / grok）`}
        spellCheck="false" autoComplete="off" value={filter} onChange={event => setFilter(event.target.value)}/>}
      <div className="gateway-catalog" aria-label="网关模型">
        {visibleModels.map(model => {
          const active = models.some(row => row.plan === 'biscuit-gateway' && row.base_url === reply.base_url &&
            row.model === model.id && row.using);
          return <button className="catalog-model" disabled={locked} type="button" key={model.id}
            aria-pressed={active} onClick={async () => {
              const connection = fields();
              const result = await run('gateway_activate', { ...connection, model: model.id });
              if (result?.active) {
                setSource(result.active);
                if (token.current) token.current.value = '';
                setActivated(true);
                if (result.reveal && connection.key) {
                  const plan = passTiers.find(row => quota.plan.toLowerCase().includes(row.plan_key) ||
                    row.limit_usd === quota.limit_usd);
                  setReveal({ token: connection.key, plan_key: plan?.plan_key, limit_usd: quota.limit_usd, active: result.active });
                }
              }
            }}>
            <span>{model.label}{model.label !== model.id && <small>{model.id}</small>}
              <small>{[
                model.limit && '上下文 ' + model.limit.toLocaleString('zh-CN'),
                model.vision && '支持图片', model.tools && '支持工具',
              ].filter(Boolean).join(' · ')}</small>
            </span>
            {active ? <span className="using"><Check size={14}/>使用中</span> : <ChevronRight size={16}/>}
          </button>;
        })}
        {!visibleModels.length && <p className="small-note">没有匹配的模型。</p>}
      </div>
    </> : quota?.status === 'active' && <p>此订阅当前没有可用模型。</p>}
    {activated && <button type="button" className="act gateway-return" onClick={close}>回到对话 <kbd>Esc</kbd></button>}
    {reveal && <PassReveal pass={reveal} dismiss={() => setReveal(null)} start={() => {
      setReveal(null);
      if (reveal.active) close();
    }}/>}
  </>;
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
  const [source, setSource] = useState('gateway');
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
      } else if (!action.startsWith('gateway_')) {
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
    area.current?.closest('.shelf__pane')?.scrollTo(0, 0);
    if (controller.current?.login) cancel();
    setClient(null);
    setLaunch(null);
    setNote('');
    setProblem('');
    confirm('');
    if (view === 'clients') refreshClients();
    else setSource('gateway');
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
            <SourceSwitcher selected={source} onChange={chooseSource}/>
            <div id="model-source-panel" role="tabpanel" aria-labelledby={'model-source-' + source}>
              {source === 'chatgpt' && <Accounts {...{ data, run, locked, status, confirmId, confirm }}
                api={{ usage: () => openExternal(api, usage).catch(() => setProblem('无法打开用量页面。')) }}/>}
              {source === 'plans' && (data.plans ?
                <PlanForm plans={data.plans} save={fields => run('save', fields)} locked={locked}
                  run={run} catalogs={catalogs} clear={() => setProblem('')}/> :
                trusted && !active && <button className="act" onClick={() => run('list')}>重新读取套餐</button>)}
              {source === 'gateway' && <Gateway {...{ api, models, run, locked, trusted }} close={api.closeSettings} onProblem={setProblem}/>}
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

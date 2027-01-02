import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowUpRight, Check, ChevronRight, RefreshCw } from 'lucide-react';

const openPayment = (api, url) => api.invoke('open_url', { url });
const gatewayPreference = 'biscuit-gateway-url';
const pendingGatewayOrder = 'biscuit-gateway-pending-order';
const defaultGateway = 'https://api.feiyuz123.com/v1';
function lastGateway() {
  try { return localStorage.getItem(gatewayPreference) || defaultGateway; } catch { return defaultGateway; }
}

const usd = new Intl.NumberFormat('zh-CN', {
  style: 'currency', currency: 'USD', currencyDisplay: 'narrowSymbol', maximumFractionDigits: 9,
});
const quotaStatus = { active: '有效', expired: '已到期', revoked: '已吊销', exhausted: '额度已用完' };
const passTiers = [
  { plan_key: 'starter', name: 'Starter', label: '轻量档', description: '适合偶尔写代码和小改动。', price_usd: 2.9, limit_usd: 2, days: 30 },
  { plan_key: 'pro', name: 'Pro', label: '主力档', description: '适合每天写代码、调试和迭代。', price_usd: 7.4, limit_usd: 5.3, days: 30 },
  { plan_key: 'max', name: 'Max', label: '重度档', description: '适合多项目并行和长任务。', price_usd: 15, limit_usd: 11, days: 30 },
];
const terminalClaimErrors = new Set([
  '没有找到付款订单，或领取凭据无效。', '订单领取凭据格式不正确。', 'Biscuit 网关返回的领取状态不正确。',
]);

function validatePendingOrder(data) {
  if (!data || typeof data !== 'object') return;
  const { base_url, order_id, claim_secret, plan_key, provider, checkout_url, expires_at } = data;
  if (!passTiers.some(plan => plan.plan_key === plan_key) ||
      typeof order_id !== 'string' || order_id.length !== 36 || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(order_id) ||
      typeof claim_secret !== 'string' || claim_secret.length !== 64 || !/^[a-f0-9]{64}$/.test(claim_secret) ||
      typeof expires_at !== 'string' || !Number.isFinite(Date.parse(expires_at)) ||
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

function PassReveal({ pass, dismiss, start }) {
  const panel = useRef(null);
  const cardBtn = useRef(null);
  const flipper = useRef(null);
  const [copied, setCopied] = useState('');
  const [flipped, setFlipped] = useState(false);
  const tier = passTiers.find(row => row.plan_key === pass.plan_key);
  const amount = '$' + Number(pass.limit_usd ?? tier?.limit_usd ?? 0).toFixed(2);
  useLayoutEffect(() => {
    cardBtn.current?.focus({ preventScroll: true });
    panel.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, []);

  function flip() {
    // Release the entrance animation before the transition, even on an early first click.
    flipper.current.classList.remove('is-entering');
    void flipper.current.offsetWidth;
    setFlipped(value => !value);
  }

  return <section ref={panel} className="pass-reveal--inline" aria-label="Biscuit Pass 已领取"
    onKeyDown={event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        dismiss();
      }
    }}>
    <button ref={cardBtn} type="button" className="pass-card" data-tier={tier?.plan_key ?? 'starter'}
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
            {tier && <span>{usd.format(tier.price_usd)} · {tier.days}d</span>}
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
      <button type="button" className="primary" onClick={() => { start(); }}>
        {pass.active ? '开始使用' : '关闭'}
      </button>
    </div>
  </section>;
}

function rememberGateway(base) {
  try { localStorage.setItem(gatewayPreference, base); } catch { /* Session only. */ }
}

function writePendingOrder(order) {
  const raw = JSON.stringify(order);
  try { localStorage.setItem(pendingGatewayOrder, raw); } catch { /* Session only. */ }
  return raw;
}

function PassTiers({ selected, disabled, subscribe, children }) {
  return <div className="pass-tiers" aria-label="订阅档位" role="group">
    {passTiers.map(plan => <article className="pass-tier" key={plan.plan_key} data-tier={plan.plan_key}
      aria-labelledby={'pass-tier-' + plan.plan_key}>
      <div className="pass-tier__head">
        <h2 id={'pass-tier-' + plan.plan_key}>{plan.name}</h2>
        {plan.plan_key === 'pro' && <span className="pass-tier__badge">推荐</span>}
      </div>
      <p className="pass-tier__description">{plan.label} · {plan.description}</p>
      <div className="pass-tier__amount">
        <strong>{usd.format(plan.limit_usd)}</strong><span>模型额度</span>
      </div>
      <p className="pass-tier__price">{usd.format(plan.price_usd)} · {plan.days} 天</p>
      <ul>
        {['六大厂商全系模型', '自动激活即用', '手动续订'].map(feature =>
          <li key={feature}><Check size={14} aria-hidden="true"/>{feature}</li>)}
      </ul>
      <button type="button" className="pass-tier__buy" disabled={disabled}
        onClick={() => subscribe(plan.plan_key)}>
        {selected === plan.plan_key ? '订单处理中' : '立即订阅'}<ArrowUpRight size={15} aria-hidden="true"/>
      </button>
      {selected === plan.plan_key && children}
    </article>)}
  </div>;
}

function PassAccount({ panel, activeModel, locked, refresh, activate }) {
  const [filter, setFilter] = useState('');
  const quota = panel?.quota;
  const models = panel?.models || [];
  const query = filter.trim().toLowerCase();
  const visibleModels = models.filter(model => model.id.toLowerCase().includes(query) || model.label.toLowerCase().includes(query));

  return <section className="pass-account" aria-labelledby="pass-account-title">
    <div className="pass-account__head">
      <h2 id="pass-account-title">我的订阅</h2>
      <button type="button" className="act" disabled={locked} onClick={refresh}><RefreshCw size={14}/>刷新额度与模型</button>
    </div>
    {quota && <dl className="gateway-quota" aria-label="订阅额度">
      <div><dt>当前套餐</dt><dd>{quota.plan}</dd></div>
      <div><dt>状态</dt><dd>{quotaStatus[quota.status]}</dd></div>
      <div><dt>剩余额度（USD）</dt><dd>{usd.format(quota.remaining_usd)} <span>/ {usd.format(quota.limit_usd)}</span></dd></div>
      <div><dt>到期日期</dt><dd><time dateTime={quota.expires_at}>{new Date(quota.expires_at).toLocaleDateString('zh-CN')}</time></dd></div>
    </dl>}
    {!!models.length && <>
      <div className="pass-model-search">
        <div><label htmlFor="pass-model-search">搜索订阅模型</label> <small>{models.length} 个可用</small></div>
        <input className="gateway-filter" type="search" id="pass-model-search"
          placeholder="搜索模型名称或 ID" spellCheck="false" autoComplete="off"
          value={filter} onChange={event => setFilter(event.target.value)}/>
      </div>
      <div className="gateway-catalog" role="group" aria-label="订阅模型">
        {visibleModels.map(model => {
          const active = model.id === activeModel;
          return <button className="catalog-model" disabled={locked} type="button" key={model.id}
            aria-pressed={active} onClick={() => activate(model.id)}>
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
    </>}
    {!models.length && quota?.status === 'active' && <p>此订阅当前没有可用模型。</p>}
  </section>;
}

export function BiscuitPass({ api, workspace, models, status, trusted, visible }) {
  const saved = models.filter(row => row.plan === 'biscuit-gateway');
  const [base, setBase] = useState(lastGateway);
  const [panel, setPanel] = useState(null);
  const [checkoutStatus, setCheckoutStatus] = useState(null);
  const [reveal, setReveal] = useState(null);
  const [problem, setProblem] = useState('');
  const [progress, setProgress] = useState('');
  const checkout = useRef(null);
  const accountTask = useRef(null);
  const savedSource = saved.find(row => row.using) || saved.find(row => row.name === panel?.source) || saved[0];
  const source = savedSource?.name;
  const currentPanel = panel?.source === source ? panel : null;
  const locked = trusted !== true || !!status.busy || !!progress || !!checkoutStatus;

  function suspendCheckout() {
    const task = checkout.current;
    if (!task) return;
    checkout.current = null;
    clearTimeout(task.timer);
    task.controller.abort();
    return task;
  }

  function finishCheckout(error) {
    const task = suspendCheckout();
    clearPendingOrder(task?.raw);
    setCheckoutStatus(null);
    setProblem(error || '');
  }

  function reopenPayment(url) {
    setProblem('');
    openPayment(api, url).catch(() => setProblem('无法打开付款页面，请重试。'));
  }

  function pollOrder(task, message, delay = 0) {
    const { controller, order } = task;
    const { base_url, order_id, claim_secret, plan_key, checkout_url } = order;
    const update = (text, paid = false) => setCheckoutStatus({ text, plan: plan_key, url: paid ? '' : checkout_url });
    const expire = () => finishCheckout('付款订单已过期，请重新发起订阅。');
    update(message);
    async function poll() {
      const result = await api.request('subscription', {
        action: 'gateway_order_claim', base_url, order_id, claim_secret,
      }, controller.signal).catch(() => null);
      if (controller.signal.aborted) return;
      if (result?.status === 'claimed') {
        finishCheckout(result.activation_error);
        if (!result.token) return setProblem('此订单的兑换码已领取。');
        if (result.active) {
          setPanel({ source: result.active, quota: result.quota, models: result.models });
          setBase(result.base_url);
          rememberGateway(result.base_url);
        }
        setReveal({ ...result, plan_key });
        return;
      }
      if (result?.status === 'expired') return expire();
      if (terminalClaimErrors.has(result?.error)) return finishCheckout(result.error);
      if (result?.status === 'activating') task.paid = true;
      update(task.paid ? '付款已确认，正在启用模型…' :
        result?.status === 'pending' ? '等待付款确认…' : '正在重试确认付款…', task.paid);
      task.timer = setTimeout(poll, 3000);
    }
    if (delay > 0) task.timer = setTimeout(poll, delay);
    else void poll();
  }

  useEffect(() => {
    if (!visible || !trusted || checkout.current) return;
    const pending = readPendingOrder();
    if (pending) {
      const task = { ...pending, controller: new AbortController() };
      checkout.current = task;
      pollOrder(task, '正在确认上次付款订单…');
    }
  }, [visible, trusted]);

  useEffect(() => () => {
    suspendCheckout();
    accountTask.current?.abort();
  }, []);

  async function beginCheckout(plan) {
    if (checkout.current || locked) return;
    setProblem('');
    const base_url = savedSource?.base_url || lastGateway();
    const controller = new AbortController();
    const task = { controller };
    checkout.current = task;
    setCheckoutStatus({ text: '正在创建付款订单…', plan });
    try {
      const result = await api.request('subscription', {
        action: 'gateway_order_create', base_url, plan_key: plan,
      }, controller.signal);
      if (controller.signal.aborted) return;
      if (result.error) return finishCheckout(result.error);
      const order = validatePendingOrder(result);
      if (order?.plan_key !== plan || order.base_url !== base_url) throw new Error();
      task.raw = writePendingOrder(order);
      task.order = order;
      reopenPayment(order.checkout_url);
      pollOrder(task, '等待付款确认…', 3000);
    } catch {
      if (!controller.signal.aborted) finishCheckout('无法创建付款订单，请重试。');
    }
  }

  async function manage(message, action) {
    if (accountTask.current) return;
    const task = new AbortController();
    accountTask.current = task;
    setProgress(message);
    setProblem('');
    const request = async (op, fields) => {
      const reply = await api.request('subscription', { action: op, ...fields }, task.signal);
      if (reply.error) throw Error(reply.error);
      return reply;
    };
    try {
      await action(request);
    } catch (error) {
      if (!task.signal.aborted) setProblem(error.message);
    } finally {
      if (accountTask.current === task) {
        accountTask.current = null;
        setProgress('');
      }
    }
  }

  function refresh() {
    return manage('正在读取订阅额度与模型…', async request => {
      let reply;
      for (let attempt = 0; ; attempt++) {
        try {
          reply = await request('gateway_models', { source });
          break;
        } catch (error) {
          if (attempt < 2 && error.message === '上一次操作尚未结束，请稍后再试。') {
            await new Promise(resolve => setTimeout(resolve, 250));
            continue;
          }
          throw error;
        }
      }
      setPanel({ ...reply, source });
    });
  }

  useEffect(() => {
    if (visible && trusted && workspace && source && !currentPanel && !checkout.current) void refresh();
  }, [visible, trusted, workspace, source, checkoutStatus?.plan]);

  function switchModel(model) {
    if (savedSource?.using && model === savedSource.model) return;
    return manage('正在切换模型…', async request => {
      const reply = await request('gateway_activate', { source, model });
      setPanel({ ...currentPanel, source: reply.active });
    });
  }

  async function importPass(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = { base_url: base.trim(), key: form.elements.token.value.trim() };
    await manage('正在导入订阅…', async request => {
      const reply = await request('gateway_models', fields);
      const model = reply.models[0];
      if (!model) throw Error('此订阅当前没有可用模型。请检查订阅状态和剩余额度。');
      const activated = await request('gateway_activate', { ...fields, model: model.id });
      setPanel({ ...reply, source: activated.active });
      setBase(reply.base_url);
      rememberGateway(reply.base_url);
      form.reset();
      const disclosure = form.closest('details');
      if (disclosure) {
        disclosure.open = false;
        disclosure.querySelector('summary').focus();
      }
      if (activated.reveal) {
        const plan = passTiers.find(row => reply.quota.plan.toLowerCase().includes(row.plan_key) ||
          row.limit_usd === reply.quota.limit_usd);
        setReveal({ token: fields.key, plan_key: plan?.plan_key, limit_usd: reply.quota.limit_usd, active: activated.active });
      }
    });
  }

  if (!visible) return null;
  return <>
    {source && <PassAccount panel={currentPanel} activeModel={savedSource.using ? savedSource.model : null}
      locked={locked} refresh={refresh} activate={switchModel}/>}
    <PassTiers selected={checkoutStatus?.plan} disabled={locked} subscribe={beginCheckout}>
      {checkoutStatus && <div className="pass-checkout">
        <span role="status">{checkoutStatus.text}</span>
        {checkoutStatus.url && <>
          <button type="button" className="act" onClick={() => reopenPayment(checkoutStatus.url)}>打开付款页面<ArrowUpRight size={14}/></button>
          <button type="button" className="act" onClick={() => finishCheckout()}>取消</button>
        </>}
      </div>}
    </PassTiers>
    {progress && <p className="connection-progress" role="status">{progress}</p>}
    {problem && <p className="provider-warning" role="alert">{problem}</p>}
    <details className="pass-import">
      <summary>已有网页端兑换码或换机导入？</summary>
      <form className="plan-form" onSubmit={importPass}>
        <label>网关地址
          <input type="url" autoComplete="off" spellCheck="false" required maxLength={2048}
            placeholder={defaultGateway} value={base} disabled={locked}
            onChange={event => { setBase(event.target.value); event.currentTarget.form.elements.token.value = ''; }}/>
        </label>
        <label>订阅 Token
          <input name="token" type="password" autoComplete="off" spellCheck="false" maxLength={4096}
            required placeholder="粘贴订阅 Token（biscuit_...）" disabled={locked}/>
        </label>
        <button className="primary" disabled={locked} type="submit"><RefreshCw size={14}/>读取模型与额度</button>
      </form>
    </details>
    {reveal && <PassReveal pass={reveal} dismiss={() => setReveal(null)} start={() => {
      setReveal(null);
      if (reveal.active) api.closeBiscuitPass();
    }}/>}
  </>;
}

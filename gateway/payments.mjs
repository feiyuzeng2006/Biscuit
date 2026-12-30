import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const plans = [
  { plan_key: 'starter', plan_name: '轻量档 · Starter', cny_fen: 1900, usd_cents: 290, limit_usd: 2, days: 30 },
  { plan_key: 'pro', plan_name: '主力档 · Pro', cny_fen: 4900, usd_cents: 740, limit_usd: 5.30, days: 30 },
  { plan_key: 'max', plan_name: '重度档 · Max', cny_fen: 9900, usd_cents: 1490, limit_usd: 11, days: 30 },
];
const orderId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const externalId = /^[A-Za-z0-9_-]{1,128}$/;
const notConfigured = '在线支付渠道尚未配置，请先联系管理员或使用已有兑换码。';
const afdianAck = { ec: 200, em: '' };

function providerPlan(env, provider, key) {
  return env[provider === 'afdian' ? 'AFDIAN_PLAN_' + key.toUpperCase() : 'CREEM_PRODUCT_' + key.toUpperCase()]?.trim();
}

function checkoutProvider(env) {
  if (env.AFDIAN_USER_ID?.trim() && env.AFDIAN_API_TOKEN?.trim() &&
      plans.some(plan => providerPlan(env, 'afdian', plan.plan_key))) return 'afdian';
  if (env.CREEM_API_KEY?.trim() && env.CREEM_WEBHOOK_SECRET?.trim() &&
      plans.some(plan => providerPlan(env, 'creem', plan.plan_key))) return 'creem';
  return null;
}

const displayedPlan = plan => ({ ...plan, cny: plan.cny_fen / 100 });
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);

async function signedBody(request, fail) {
  const reader = request.body?.getReader();
  if (!reader) fail(400, '缺少支付通知内容。');
  const bytes = new Uint8Array(256 * 1024);
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return bytes.subarray(0, size);
      if (size + value.length > bytes.length) fail(413, '支付通知超过大小限制。');
      bytes.set(value, size);
      size += value.length;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function cnyFen(amount) {
  if (typeof amount !== 'string' && typeof amount !== 'number') return null;
  const parts = /^(\d{1,10})(?:\.(\d{1,2}))?$/.exec(String(amount));
  return parts ? Number(parts[1]) * 100 + Number((parts[2] ?? '').padEnd(2, '0')) : null;
}

export async function payments(request, path, env, db, fetcher, { json, fail, readObject, readJson, cors, now }) {
  const input = () => readObject(request, 16_384);
  const reply = (data, status) => json(data, status, cors);
  const method = path === '/v1/plans' ? 'GET' : 'POST';
  if (request.method !== method) fail(405, '请求方法不受支持。');
  const postProvider = async (url, body, headers = {}) => {
    try {
      const response = await fetcher(url, {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10_000),
        headers: { 'content-type': 'application/json', accept: 'application/json', ...headers },
        body: JSON.stringify(body),
      });
      if (response.ok) return await readJson(response.body, 256 * 1024, Error('Payment response size limit'));
      await response.body?.cancel().catch(() => {});
    } catch { /* Keep provider diagnostics and credentials out of responses. */ }
    fail(502, '暂时无法连接支付渠道，请稍后重试。');
  };
  const fulfill = async (id, receipt) => {
    if (await db.fulfillOrder(id, receipt, Date.now())) return;
    const order = await db.order(id);
    if (!order) fail(404, '没有找到此订单。');
    if (['paid', 'claimed'].includes(order.status) && (receipt === null || receipt === order.external_order_id)) return;
    fail(409, '此订单已过期，或支付流水已关联其他订单。');
  };
  if (path === '/v1/plans' || path === '/v1/orders') {
    const provider = checkoutProvider(env);
    if (path === '/v1/plans') {
      return reply({
        plans: plans.map(plan => ({ ...displayedPlan(plan),
          checkout_available: Boolean(provider && providerPlan(env, provider, plan.plan_key)) })),
        checkout_enabled: Boolean(provider), provider,
      });
    }
    const { plan_key } = await input();
    const plan = plans.find(value => value.plan_key === plan_key);
    if (!plan) fail(400, '请选择有效的 Biscuit Pass 套餐。');
    if (!provider) fail(503, notConfigured);
    const product = providerPlan(env, provider, plan_key);
    if (!product) fail(503, '此套餐尚未开通在线支付，请联系管理员。');
    const id = crypto.randomUUID();
    const claimSecret = randomBytes(32).toString('hex');
    const expires = now + 7_200_000;
    await db.createOrder({ id, plan, claimSecret, provider, now, expires });
    let checkout_url;
    if (provider === 'afdian') {
      checkout_url = 'https://afdian.com/order/create?user_id=' + encodeURIComponent(env.AFDIAN_USER_ID) +
        '&plan_id=' + encodeURIComponent(product) + '&remark=' + encodeURIComponent(id) + '&custom_order_id=' + encodeURIComponent(id);
    } else {
      const creemTest = env.CREEM_API_KEY.startsWith('creem_test_');
      const creemEndpoint = creemTest ? 'https://test-api.creem.io/v1/checkouts' : 'https://api.creem.io/v1/checkouts';
      const data = await postProvider(creemEndpoint, {
        product_id: product, request_id: id, metadata: { biscuit_order_id: id },
      }, { 'x-api-key': env.CREEM_API_KEY });
      try {
        const url = new URL(data?.checkout_url);
        const hosts = creemTest
          ? ['creem.io', 'www.creem.io', 'checkout.creem.io', 'test.creem.io']
          : ['creem.io', 'www.creem.io', 'checkout.creem.io'];
        if (url.protocol !== 'https:' || url.username || url.password || url.port ||
            !hosts.includes(url.hostname)) throw Error();
        checkout_url = url.href;
      } catch {
        fail(502, '支付渠道返回了无效的付款地址。');
      }
    }
    return reply({ ...displayedPlan(plan), order_id: id, claim_secret: claimSecret,
      provider, checkout_url, expires_at: new Date(expires).toISOString() }, 201);
  }
  if (path === '/v1/orders/claim') {
    const { order_id, claim_secret } = await input();
    if (!matches(orderId, order_id) || !matches(/^[a-f0-9]{64}$/, claim_secret)) fail(400, '订单领取凭据格式不正确。');
    const result = await db.claimOrder(order_id, claim_secret, now);
    if (!result) fail(404, '没有找到此订单，或领取凭据无效。');
    return reply(result);
  }
  if (path === '/admin/orders/fulfill') {
    const { order_id, external_order_id = null } = await input();
    if (!matches(orderId, order_id) || (external_order_id !== null && !matches(externalId, external_order_id))) {
      fail(400, '请填写有效的订单 ID 和支付流水号。');
    }
    await fulfill(order_id, external_order_id);
    return reply({ order_id, status: (await db.order(order_id)).status });
  }
  if (path === '/webhooks/creem') {
    const signature = request.headers.get('creem-signature');
    if (!env.CREEM_WEBHOOK_SECRET || !matches(/^[a-f0-9]{64}$/i, signature)) fail(401, '支付通知签名无效。');
    const raw = await signedBody(request, fail);
    const expected = createHmac('sha256', env.CREEM_WEBHOOK_SECRET).update(raw).digest();
    if (!timingSafeEqual(Buffer.from(signature, 'hex'), expected)) fail(401, '支付通知签名无效。');
    let event;
    try { event = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)); }
    catch { fail(400, '支付通知格式不正确。'); }
    if (event?.eventType !== 'checkout.completed') return reply({ received: true });
    const object = event.object;
    const id = object?.metadata?.biscuit_order_id ?? object?.request_id;
    if (!matches(orderId, id)) return reply({ received: true });
    const order = await db.order(id);
    if (!order || order.provider !== 'creem') return reply({ received: true });
    const payment = object.order;
    const receipt = payment?.id ?? object.id;
    const paidInYuan = typeof payment?.fx_currency === 'string' && payment.fx_currency.toUpperCase() === 'CNY';
    const amount = paidInYuan ? payment.fx_amount_paid : payment?.amount_paid ?? payment?.amount ?? object.amount;
    const currency = (paidInYuan ? payment.fx_currency : payment?.currency ?? object.currency)?.toString().toUpperCase();
    const product = payment?.product ?? object.product?.id ?? object.product;
    const planDef = plans.find(p => p.plan_key === order.plan_key);
    const minAmount = currency === 'USD' ? (planDef?.usd_cents ?? order.cny_fen)
      : currency === 'CNY' ? order.cny_fen : null;
    if (!matches(externalId, receipt) || (payment?.status != null && payment.status !== 'paid') ||
        (product != null && product !== providerPlan(env, 'creem', order.plan_key)) ||
        (currency != null && minAmount === null) ||
        ((amount != null || currency != null) && (!Number.isSafeInteger(amount) || amount < (minAmount ?? order.cny_fen)))) {
      fail(400, '支付状态、金额或套餐与订单不符。');
    }
    await fulfill(id, receipt);
    return reply({ received: true });
  }
  if (path === '/webhooks/afdian') {
    if (!env.AFDIAN_USER_ID || !env.AFDIAN_API_TOKEN) fail(503, notConfigured);
    const notice = await input();
    const receipt = notice.data?.order?.out_trade_no;
    if (!matches(externalId, receipt)) fail(400, '支付通知缺少有效的流水号。');
    const params = JSON.stringify({ out_trade_no: receipt });
    const ts = Math.floor(now / 1000);
    const user_id = env.AFDIAN_USER_ID;
    const sign = createHash('md5').update(env.AFDIAN_API_TOKEN + 'params' + params + 'ts' + ts + 'user_id' + user_id).digest('hex');
    const verified = await postProvider('https://afdian.com/api/open/query-order', { user_id, params, ts, sign });
    const payment = verified?.ec === 200 && Array.isArray(verified.data?.list)
      ? verified.data.list.find(value => value?.out_trade_no === receipt) : null;
    if (payment?.status !== 2) fail(400, '无法确认此爱发电订单已付款。');
    const ids = [payment.custom_order_id, payment.remark].filter(value => matches(orderId, value));
    if (!ids.length) return reply(afdianAck);
    const [id] = ids;
    const order = await db.order(id);
    if (!order || order.provider !== 'afdian') return reply(afdianAck);
    if (ids.some(value => value !== id) || cnyFen(payment.total_amount) < order.cny_fen ||
        (payment.plan_id && payment.plan_id !== providerPlan(env, 'afdian', order.plan_key))) {
      fail(400, '支付金额或套餐与订单不符。');
    }
    await fulfill(id, receipt);
    return reply(afdianAck);
  }
}

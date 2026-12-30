import { adminAuthorized, bearer, ledger, quota, SCALE, statusOf, units } from './ledger.mjs';
import { payments } from './payments.mjs';
import { apiKey, defaultModels, directModel, directModelIds, openRouter, pricesFor, routeFor } from './upstreams.mjs';

const modelId = /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._:-]+$/;
const allowedRule = /^[a-zA-Z0-9._-]+\/(?:\*|[a-zA-Z0-9._:-]+)$/;
const autoExcludedVariant = /:(?:batch|tee|free|exacto)$/;

function matchesRule(id, rule) {
  return rule === id || (rule.endsWith('/*') && id.startsWith(rule.slice(0, -1)));
}

function isAllowed(id, rules) {
  return rules.some(rule => matchesRule(id, rule));
}
const requestFields = new Set([
  'model', 'messages', 'stream', 'stream_options', 'max_tokens', 'max_completion_tokens',
  'tools', 'tool_choice', 'parallel_tool_calls', 'response_format', 'stop', 'seed', 'n',
  'temperature', 'top_p', 'top_k', 'frequency_penalty', 'presence_penalty', 'logprobs', 'top_logprobs',
  'reasoning', 'reasoning_effort', 'verbosity', 'cache_control', 'prompt_cache_key', 'prompt_cache_retention',
]);
const timeout = 240_000;
const encoder = new TextEncoder();

class GatewayError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const json = (value, status = 200, extraHeaders = {}) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extraHeaders },
  });

function publicCors(request, env, method) {
  const configured = env.CORS_ORIGIN?.trim();
  const origin = request.headers.get('origin');
  let allow = '*';
  if (configured) {
    const allowed = configured.split(',').map(s => s.trim()).filter(Boolean);
    if (!origin || !allowed.includes(origin)) return { vary: 'Origin' };
    allow = origin;
  }
  return {
    'access-control-allow-origin': allow,
    'access-control-allow-methods': method + ', OPTIONS',
    'access-control-allow-headers': method === 'POST' ? 'Content-Type, Accept' : 'Authorization, Accept',
    ...(allow !== '*' ? { vary: 'Origin' } : {}),
  };
}
function fail(status, message) {
  throw new GatewayError(status, message);
}

async function readJson(body, limit, tooLarge) {
  const reader = body?.getReader();
  if (!reader) throw Error('Missing JSON body');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let text = '';
  let complete = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        complete = true;
        return JSON.parse(text + decoder.decode());
      }
      size += value.byteLength;
      if (size > limit) throw tooLarge;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    if (!complete) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function readObject(request, limit) {
  try {
    const data = await readJson(request.body, limit, new GatewayError(413, '请求内容超过网关大小限制。'));
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch (error) {
    if (error instanceof GatewayError) throw error;
  }
  fail(400, '请提交有效的 JSON 对象。');
}

const parsePrice = value => {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const price = Number(value);
  return Number.isFinite(price) && price >= 0 ? price : null;
};
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;

function catalog(fetcher) {
  let cached;
  return async () => {
    if (cached && cached.until > Date.now()) return cached.models;
    const response = await fetcher(openRouter.url + '/models', { signal: AbortSignal.timeout(10_000), redirect: 'manual' });
    if (!response.ok) {
      await response.body?.cancel();
      fail(502, '暂时无法读取 OpenRouter 模型目录。');
    }
    let data;
    try {
      ({ data } = await readJson(response.body, 4_000_000, Error('Catalog size limit')));
      if (!Array.isArray(data)) throw Error('Invalid catalog');
    } catch {
      fail(502, '暂时无法读取 OpenRouter 模型目录。');
    }
    const rows = new Map();
    for (const row of data) {
      if (typeof row?.id !== 'string' || row.id.length > 128 || !modelId.test(row.id) ||
          !count(row.context_length) || row.context_length > 10_000_000) continue;
      const pricing = row.pricing || {};
      const input = parsePrice(pricing.prompt);
      const output = parsePrice(pricing.completion);
      if (input === null || output === null) continue;
      const parameters = row.supported_parameters;
      const modalities = row.architecture?.input_modalities;
      const vision = Array.isArray(modalities) && modalities.includes('image');
      rows.set(row.id, {
        id: row.id, name: typeof row.name === 'string' ? row.name.slice(0, 200) : row.id,
        object: 'model', context_length: row.context_length,
        created: count(row.created) ?? 0,
        vision, tools: Array.isArray(parameters) && parameters.includes('tools'),
        maxTokens: Math.min(count(row.top_provider?.max_completion_tokens) || row.context_length, row.context_length),
        prices: {
          input, output, request: parsePrice(pricing.request) ?? 0,
          image: Math.max(parsePrice(pricing.image) ?? 0, parsePrice(pricing.image_input) ?? 0),
          read: parsePrice(pricing.input_cache_read) ?? input,
          write: parsePrice(pricing.input_cache_write) ?? input,
        },
      });
    }
    cached = { models: rows, until: Date.now() + 300_000 };
    return rows;
  };
}

function scope(row, allowed) {
  return row.models ? JSON.parse(row.models).filter(id => isAllowed(id, allowed)) : allowed;
}

async function manage(request, db, path, allowed, now) {
  if (path === '/admin/tokens' && request.method === 'GET') {
    return json({ data: (await db.list()).map(row => ({ id: row.id, models: scope(row, allowed), ...quota(row, now) })) });
  }
  if (path === '/admin/tokens' && request.method === 'POST') {
    const { plan = 'Biscuit', limit_usd, days, models } = await readObject(request, 16_384);
    if (typeof plan !== 'string' || !plan.trim() || plan.length > 80 ||
        typeof limit_usd !== 'number' || !Number.isFinite(limit_usd) || units(limit_usd) < 1 ||
        limit_usd > 10_000 || !Number.isInteger(days) || days < 1 || days > 3650 ||
        (models !== undefined && (!Array.isArray(models) || !models.length ||
          models.some(id => !allowedRule.test(id) || !isAllowed(id, allowed))))) {
      fail(400, '请输入有效的套餐名称、美元额度、有效天数和模型白名单。');
    }
    const expires = now + days * 86_400_000;
    const issued = await db.issue({ plan: plan.trim(), models: models ? JSON.stringify([...new Set(models)]) : null,
      limit: units(limit_usd), expires });
    return json({ ...issued, plan: plan.trim(), limit_usd: units(limit_usd) / SCALE,
      expires_at: new Date(expires).toISOString(), models: models ? [...new Set(models)] : allowed }, 201);
  }
  if (path === '/admin/tokens/revoke' && request.method === 'POST') {
    const { id } = await readObject(request, 16_384);
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) fail(400, '请提供订阅 ID。');
    if (!await db.revoke(id)) fail(404, '没有找到此订阅。');
    return json({ id, status: 'revoked' });
  }
  fail(404, '未找到此网关接口。');
}

function requestBudget(body, model) {
  const requested = body.max_completion_tokens ?? body.max_tokens;
  const max = requested ?? Math.min(8192, model.maxTokens);
  if (!Number.isSafeInteger(max) || max < 1) fail(400, '输出 token 上限必须为正整数。');
  body.max_tokens = Math.min(max, model.maxTokens);
  delete body.max_completion_tokens;

  let images = 0;
  let explicitCache = false;
  for (const message of body.messages) {
    if (!message || typeof message !== 'object') fail(400, '消息格式不正确。');
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part?.type === 'image_url') images++;
      else if (part?.type !== 'text' && part?.type !== 'refusal') fail(400, '此网关支持文本和图片消息。');
      if (part.cache_control?.type === 'ephemeral') explicitCache = true;
    }
  }
  if (images && !model.vision) fail(400, '所选模型不支持图片。');
  // Count UTF-8 bytes as a conservative text estimate. Images can consume the model's context.
  const input = images ? model.context_length : Math.min(model.context_length,
    encoder.encode(JSON.stringify([body.messages, body.tools])).length + 16 * body.messages.length);
  const prices = pricesFor(model, input, body.max_tokens);
  const price = input * Math.max(prices.input, prices.read, prices.write) +
    body.max_tokens * prices.output + prices.request + images * prices.image;
  const reserve = Math.max(1, Math.ceil(price * SCALE));
  if (!Number.isSafeInteger(reserve)) fail(402, '预计请求费用超出订阅额度。');
  return { reserve, images, explicitCache };
}

function actualCost(usage, model, budget, route) {
  if (!route.direct) {
    const exact = parsePrice(usage?.cost);
    if (exact !== null && Number.isSafeInteger(units(exact))) return units(exact);
  }

  const deepSeek = route.upstream.secret === 'DEEPSEEK_API_KEY';
  const nativeHit = deepSeek ? count(usage?.prompt_cache_hit_tokens) : null;
  const nativeMiss = deepSeek ? count(usage?.prompt_cache_miss_tokens) : null;
  const nativeInput = nativeHit !== null && nativeMiss !== null ? count(nativeHit + nativeMiss) : null;
  const input = nativeInput ?? count(usage?.prompt_tokens);
  const output = count(usage?.completion_tokens);
  if (input === null || output === null) return budget.reserve;
  const details = usage.prompt_tokens_details;
  const hit = Math.min(input, nativeHit ?? count(details?.cached_tokens) ?? count(usage.cached_tokens) ??
    (nativeMiss === null ? 0 : Math.max(0, input - nativeMiss)));
  const write = Math.min(input - hit, count(details?.cache_write_tokens) ?? count(details?.cache_creation_input_tokens) ?? 0);
  const prices = pricesFor(model, input, output);
  const readPrice = budget.explicitCache ? (prices.explicitRead ?? prices.read) : prices.read;
  const estimate = units((input - hit - write) * prices.input + hit * readPrice + write * prices.write +
    output * prices.output + prices.request + budget.images * prices.image);
  return Number.isSafeInteger(estimate) ? estimate : budget.reserve;
}

function upstreamError(data) {
  return Boolean(data?.error || data?.type === 'error' || data?.base_resp?.status_code > 0 ||
    (Array.isArray(data?.choices) && data.choices.some(choice =>
      choice?.error || choice?.finish_reason === 'error')));
}

// Buffer one frame so upstream failures can be replaced before sending them.
function relay(body, settle, ctx, preferCost) {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let pending = '', size = 0, usage, settlement, cancelled = false;
  const emit = (controller, text) => { if (controller && !cancelled) controller.enqueue(encoder.encode(text)); };
  const close = controller => { if (controller && !cancelled) controller.close(); };
  const done = () => settlement ??= settle(usage);
  function frame(raw) {
    const lines = raw.split(/\r\n|\n|\r/);
    const message = lines.filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).replace(/^ /, '')).join('\n');
    if (lines.some(line => /^event: *error$/.test(line))) return null;
    if (!message || message === '[DONE]') return raw;
    const data = JSON.parse(message);
    if (data?.usage && (!preferCost || data.usage.cost != null || usage?.cost == null)) usage = data.usage;
    return upstreamError(data) ? null : raw;
  }
  const failure = 'data: {"error":{"message":"上游请求未能完成。","code":502}}\n\ndata: [DONE]\n\n';
  async function forward(controller) {
    try {
      for (;;) {
        const { value, done: end } = await reader.read();
        size += value?.byteLength ?? 0;
        if (size > 64_000_000) throw Error('Stream size limit');
        pending += decoder.decode(value, { stream: !end });
        let boundary, produced = false;
        while ((boundary = /\r\n\r\n|\n\r?\n|\r\r/.exec(pending))) {
          const length = boundary.index + boundary[0].length;
          if (length > 2_000_000) throw Error('Frame size limit');
          const raw = pending.slice(0, length);
          pending = pending.slice(length);
          const safe = frame(raw);
          if (safe === null) throw Error('Upstream error frame');
          if (raw.split(/\r\n|\n|\r/).some(line => /^data: *\[DONE\]$/.test(line))) await done();
          emit(controller, safe);
          produced = true;
        }
        if (pending.length > 2_000_000) throw Error('Frame size limit');
        if (end) {
          if (pending) {
            const safe = frame(pending);
            if (safe === null) throw Error('Upstream error frame');
            emit(controller, safe);
          }
          await done();
          close(controller);
          return;
        }
        if (controller && produced) return;
      }
    } catch {
      await reader.cancel().catch(() => {});
      await done();
      emit(controller, failure);
      close(controller);
    }
  }
  let pulling;
  return new ReadableStream({
    pull(controller) {
      pulling = forward(controller);
      return pulling;
    },
    cancel() {
      cancelled = true;
      const drain = Promise.resolve(pulling).catch(() => {}).then(() => forward()).catch(() => {});
      if (ctx) ctx.waitUntil(drain);
      else return drain;
    },
  });
}

async function completion(request, row, allowed, loadCatalog, db, env, fetcher, ctx, now) {
  const state = statusOf(row, now);
  if (state === 'expired') fail(403, '订阅已到期，请续订后重试。');
  if (row.lease_until > now) fail(429, '此订阅已有请求正在处理，请稍后重试。');
  if (state === 'exhausted') fail(402, '订阅美元额度已用完，请续订后重试。');
  const input = await readObject(request, 20_000_000);
  if (typeof input.model !== 'string' || !modelId.test(input.model) || !isAllowed(input.model, allowed)) {
    fail(403, '该模型不在此订阅的白名单内。');
  }
  let route = routeFor(input.model);
  if (route.direct && !apiKey(route.upstream, env) && apiKey(openRouter, env)) {
    route = { upstream: openRouter, model: input.model, direct: false };
  }
  const { upstream } = route;
  const key = apiKey(upstream, env);
  if (!key) fail(503, `网关尚未启用 ${upstream.name}。`);
  if (!Array.isArray(input.messages) || !input.messages.length ||
      (input.n !== undefined && input.n !== 1) ||
      (input.tools && (!Array.isArray(input.tools) || input.tools.some(tool => tool?.type !== 'function')))) {
    fail(400, '请提交消息，网关每次仅生成一个结果，工具须为函数类型。');
  }
  const model = route.direct ? directModel(input.model, upstream) : (await loadCatalog()).get(input.model);
  if (!model) fail(503, `${upstream.name} 当前未提供此模型。`);
  const body = Object.fromEntries(Object.entries(input).filter(([field]) => requestFields.has(field)));
  body.model = route.model;
  if (route.direct && body.stream === true && body.stream_options?.include_usage === undefined) {
    body.stream_options = { ...body.stream_options, include_usage: true };
  }
  const budget = requestBudget(body, model);
  const lease = crypto.randomUUID();
  now = Date.now();
  if (!await db.reserve(row.id, lease, budget.reserve, now, now + timeout + 60_000)) {
    const current = await db.find(bearer(request));
    if (!current || current.revoked) fail(401, '订阅 Token 无效或已吊销。');
    if (current.expires_at <= now) fail(403, '订阅已到期，请续订后重试。');
    if (current.lease_until > now) fail(429, '此订阅已有请求正在处理，请稍后重试。');
    fail(402, '订阅余额不足以处理此请求，请减少输入或输出上限，或续订。');
  }

  const settle = usage => db.settle(row.id, lease, actualCost(usage, model, budget, route));
  let response;
  try {
    response = await fetcher(upstream.url + '/chat/completions', {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(timeout),
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    // The upstream may have accepted the request before the connection failed.
    await settle();
    fail(502, `无法完成 ${upstream.name} 请求，请稍后重试。`);
  }
  if (!response.ok) {
    await db.settle(row.id, lease, 0);
    await response.body?.cancel().catch(() => {});
    if (response.status === 429) fail(429, `${upstream.name} 暂时限流，请稍后重试。`);
    if (response.status === 402) fail(402, `网关的 ${upstream.name} 余额不足，请联系管理员。`);
    if ([400, 413, 422].includes(response.status)) {
      fail(response.status, `${upstream.name} 未接受请求，请检查模型支持的参数及输入长度。`);
    }
    fail(502, `${upstream.name} 当前无法完成请求。`);
  }
  const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (mime === 'text/event-stream' && response.body) {
    return new Response(relay(response.body, settle, ctx, !route.direct), { headers: {
      'content-type': 'text/event-stream', 'cache-control': 'no-store, no-transform', 'x-accel-buffering': 'no',
    } });
  }
  let payload;
  try { payload = await readJson(response.body, 16_000_000, Error('Completion size limit')); }
  catch {
    await settle();
    fail(502, `${upstream.name} 返回了无法读取的响应。`);
  }
  if (payload?.base_resp?.status_code > 0) {
    // MiniMax can report an API rejection inside a successful HTTP response.
    await db.settle(row.id, lease, 0);
    fail(502, `${upstream.name} 当前无法完成请求。`);
  }
  await settle(payload?.usage);
  if (upstreamError(payload)) fail(502, `${upstream.name} 当前无法完成请求。`);
  return json(payload);
}

const fxPrimary = 'https://api.frankfurter.dev/v1/latest?base=USD&symbols=CNY';
const fxBackup = 'https://open.er-api.com/v6/latest/USD';
const fallbackUsdCny = 6.68;

function fxLoader(fetcher) {
  let cached;
  return async () => {
    if (cached && cached.until > Date.now()) return cached.data;
    const sources = [
      {
        url: fxPrimary, name: 'ECB',
        parse: d => ({ rate: Number(d?.rates?.CNY), date: typeof d?.date === 'string' ? d.date : '' }),
      },
      {
        url: fxBackup, name: 'open.er-api',
        parse: d => ({
          rate: Number(d?.rates?.CNY),
          date: typeof d?.time_last_update_utc === 'string' ? new Date(d.time_last_update_utc).toISOString().slice(0, 10) : '',
        }),
      },
    ];
    for (const src of sources) {
      try {
        const res = await fetcher(src.url, { signal: AbortSignal.timeout(5_000), redirect: 'manual' });
        if (!res.ok) { await res.body?.cancel().catch(() => {}); continue; }
        const body = await readJson(res.body, 65_536, Error('FX size limit'));
        const { rate, date } = src.parse(body);
        if (Number.isFinite(rate) && rate > 3 && rate < 15) {
          const data = { base: 'USD', quote: 'CNY', rate: Number(rate.toFixed(4)), date, source: src.name, live: true };
          cached = { data, until: Date.now() + 4 * 3600_000 };
          return data;
        }
      } catch { /* try next source */ }
    }
    return { base: 'USD', quote: 'CNY', rate: fallbackUsdCny, date: '', source: 'fallback', live: false };
  };
}

export function createWorker(fetcher = (...args) => fetch(...args)) {
  const loadCatalog = catalog(fetcher);
  const loadFx = fxLoader(fetcher);
  return {
    async fetch(request, env, ctx) {
      const path = new URL(request.url).pathname;
      const checkout = ['/v1/plans', '/v1/orders', '/v1/orders/claim'].includes(path);
      const publicGet = ['/v1/quota', '/v1/fx'].includes(path);
      const cors = checkout || (publicGet && ['GET', 'OPTIONS'].includes(request.method))
        ? publicCors(request, env, path.startsWith('/v1/orders') ? 'POST' : 'GET') : {};
      try {
        const allowed = env.ALLOWED_MODELS === undefined ? defaultModels :
          [...new Set(env.ALLOWED_MODELS.split(',').map(id => id.trim()).filter(id => allowedRule.test(id)))];
        const db = ledger(env.DB);
        const now = Date.now();
        if (path.startsWith('/admin/')) {
          if (!await adminAuthorized(request, env.ADMIN_SECRET)) fail(401, '管理员凭据无效。');
          if (path !== '/admin/orders/fulfill') return await manage(request, db, path, allowed, now);
        }
        if ((publicGet || checkout) && request.method === 'OPTIONS') {
          return new Response(null, { status: 204, headers: { 'cache-control': 'no-store', ...cors } });
        }
        if (checkout || ['/admin/orders/fulfill', '/webhooks/afdian', '/webhooks/creem'].includes(path)) {
          return await payments(request, path, env, db, fetcher, { json, fail, readObject, readJson, cors, now });
        }
        if (path === '/v1/fx' && request.method === 'GET') {
          const data = await loadFx();
          return new Response(JSON.stringify(data), {
            status: 200,
            headers: {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': data.live ? 'public, max-age=1800' : 'no-store',
              ...cors,
            },
          });
        }
        if (!['/v1/quota', '/v1/models', '/v1/chat/completions'].includes(path)) fail(404, '未找到此网关接口。');
        const row = await db.find(bearer(request));
        if (!row) return json({ error: { message: '订阅 Token 无效。', code: 401 } }, 401, cors);
        if (path === '/v1/quota' && request.method === 'GET') return json(quota(row, now), 200, cors);
        if (row.revoked) fail(401, '订阅 Token 已吊销。');
        const models = scope(row, allowed);
        if (path === '/v1/models' && request.method === 'GET') {
          const directEnabled = [];
          const openRouterRules = [];
          for (const rule of models) {
            if (rule.endsWith('/*')) {
              const prefix = rule.slice(0, -1);
              const sampleRoute = routeFor(prefix + 'probe');
              if (sampleRoute.direct && apiKey(sampleRoute.upstream, env)) {
                for (const id of directModelIds(prefix)) directEnabled.push({ id, ...routeFor(id) });
              } else if (apiKey(openRouter, env)) {
                openRouterRules.push(rule);
              }
            } else {
              const route = routeFor(rule);
              if (route.direct && apiKey(route.upstream, env)) {
                directEnabled.push({ id: rule, ...route });
              } else if (apiKey(openRouter, env)) {
                openRouterRules.push(rule);
              }
            }
          }
          const catalogMap = openRouterRules.length ? await loadCatalog() : null;
          const seen = new Set();
          const data = [];
          const pushEntry = (model) => {
            if (!model || seen.has(model.id)) return;
            seen.add(model.id);
            const { prices, tiers, maxTokens, created, ...entry } = model;
            data.push({ ...entry, max_completion_tokens: maxTokens });
          };
          for (const { id, upstream } of directEnabled) pushEntry(directModel(id, upstream));
          if (catalogMap) {
            const matched = [];
            for (const rule of openRouterRules) {
              if (rule.endsWith('/*')) {
                const prefix = rule.slice(0, -1);
                for (const entry of catalogMap.values()) {
                  if (entry.id.startsWith(prefix) && !autoExcludedVariant.test(entry.id)) matched.push(entry);
                }
              } else {
                const entry = catalogMap.get(rule);
                if (entry) matched.push(entry);
              }
            }
            matched.sort((a, b) => (b.created || 0) - (a.created || 0));
            for (const entry of matched) pushEntry(entry);
          }
          return json({ object: 'list', data });
        }
        if (path === '/v1/chat/completions' && request.method === 'POST') {
          return await completion(request, row, models, loadCatalog, db, env, fetcher, ctx, now);
        }
        fail(405, '请求方法不受支持。');
      } catch (error) {
        if (error instanceof GatewayError) return json({ error: { message: error.message, code: error.status } }, error.status, cors);
        console.error('Biscuit gateway request failed');
        return json({ error: { message: '网关暂时不可用，请稍后重试。', code: 503 } }, 503, cors);
      }
    },
  };
}

export default createWorker();

import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import test from 'node:test';
import { sqliteLedger } from './local.mjs';
import { createWorker } from './worker.mjs';

const gpt = 'openai/gpt-5.2';
const claude = 'anthropic/claude-sonnet-4.6';
const grok = 'x-ai/grok-4.7';
const deepSeek = 'deepseek/deepseek-flash';
const prices = { prompt: '0.000001', completion: '0.000002',
  input_cache_read: '0.0000001', input_cache_write: '0.0000015' };
const models = [gpt, claude, grok, 'google/private-model'].map(id => ({
  id, name: id, context_length: 10000, top_provider: { max_completion_tokens: 4096 },
  architecture: { input_modalities: ['text', 'image'] }, supported_parameters: ['tools'], pricing: prices,
}));
const admin = 'fixture-administrator';
const secret = 'fixture-upstream-credential';

async function fixture(t, chat, settings = {}) {
  const DB = sqliteLedger();
  t.after(() => DB.close());
  const calls = [];
  const requests = [];
  const keep = [];
  const app = createWorker(async (url, options) => {
    requests.push({ url, options });
    if (url.endsWith('/models')) return Response.json({ data: models });
    const body = JSON.parse(options.body);
    calls.push(body);
    if (url.startsWith('https://openrouter.ai/')) assert.equal(options.headers.authorization, 'Bearer ' + secret);
    return chat?.(body, url) ?? Response.json({ choices: [], usage: { cost: 0.003 } });
  });
  const env = { DB, OPENROUTER_API_KEY: secret, ADMIN_SECRET: admin, ALLOWED_MODELS: [gpt, claude, grok].join(','), ...settings };
  const call = (path, token, data) => app.fetch(new Request('http://localhost' + path, {
    method: data === undefined ? 'GET' : 'POST',
    headers: token ? { authorization: 'Bearer ' + token } : {},
    body: data === undefined ? undefined : JSON.stringify(data),
  }), env, { waitUntil: task => keep.push(task) });
  const issue = async data => {
    const response = await call('/admin/tokens', admin, { plan: '测试', limit_usd: 0.01, days: 30, ...data });
    assert.equal(response.status, 201);
    return response.json();
  };
  const complete = (token, data) => call('/v1/chat/completions', token, {
    model: gpt, messages: [{ role: 'user', content: 'hi' }], max_tokens: 100, ...data,
  });
  const quota = async token => (await call('/v1/quota', token)).json();
  return { DB, keep, calls, requests, call, issue, complete, quota };
}

test('admin issues scoped tokens, lists usage without secrets, and revokes access', async t => {
  const f = await fixture(t);
  assert.equal((await f.call('/admin/tokens')).status, 401);
  assert.equal((await f.call('/admin/tokens', 'wrong', {})).status, 401);
  assert.equal((await f.call('/admin/tokens', admin, { limit_usd: 0, days: 1 })).status, 400);
  assert.equal((await f.call('/v1/models', 'wrong')).status, 401);
  const { id, token } = await f.issue({ models: [claude] });
  const catalog = await (await f.call('/v1/models', token)).json();
  assert.deepEqual(catalog.data.map(model => model.id), [claude]);
  assert.equal(catalog.data[0].vision, true);
  assert.equal(catalog.data[0].tools, true);
  assert.equal(catalog.data[0].context_length, 10000);
  assert.equal((await f.complete(token)).status, 403);
  assert.equal(f.calls.length, 0);
  const list = await (await f.call('/admin/tokens', admin)).json();
  assert.equal(list.data[0].id, id);
  assert.ok(!JSON.stringify(list).includes(token));
  assert.ok(!JSON.stringify(list).includes(secret));
  assert.equal((await f.call('/admin/tokens/revoke', admin, { id })).status, 200);
  assert.equal((await f.complete(token, { model: claude })).status, 401);
  assert.equal((await f.quota(token)).status, 'revoked');
});

test('operator whitelist overrides defaults and expired subscriptions cannot generate', async t => {
  const f = await fixture(t, null, { ALLOWED_MODELS: gpt });
  const { id, token } = await f.issue();
  const catalog = await (await f.call('/v1/models', token)).json();
  assert.deepEqual(catalog.data.map(model => model.id), [gpt]);
  assert.equal((await f.complete(token, { model: claude, models: [gpt] })).status, 403);
  await f.DB.prepare('UPDATE subscriptions SET expires_at = 0 WHERE id = ?').bind(id).run();
  assert.equal((await f.quota(token)).status, 'expired');
  assert.equal((await f.complete(token)).status, 403);
  assert.equal(f.calls.length, 0);
});

test('SSE preserves frames byte-for-byte, accounts exact cost and forwards caching fields', async t => {
  const sse = ': open\r\n\r\ndata: {"choices":[{"delta":{"content":"中文"}}]}\r\n\r\n' +
    'data: {"choices":[],"usage":{"cost":0.004123456}}\r\n\r\ndata: [DONE]\r\n\r\n';
  const bytes = new TextEncoder().encode(sse);
  const f = await fixture(t, () => new Response(new ReadableStream({
    start(controller) {
      for (let n = 0; n < bytes.length; n += 3) controller.enqueue(bytes.slice(n, n + 3));
      controller.close();
    },
  }), { headers: { 'content-type': 'text/event-stream' } }));
  const { token } = await f.issue();
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } }] }];
  const response = await f.complete(token, { messages, stream: true, prompt_cache_key: 'test', models: ['other'], plugins: [{}] });
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  assert.equal(await response.text(), sse);
  assert.deepEqual(f.calls[0].messages, messages);
  assert.equal(f.calls[0].prompt_cache_key, 'test');
  assert.equal(f.calls[0].models, undefined);
  assert.equal(f.calls[0].plugins, undefined);
  const usage = await f.quota(token);
  assert.equal(usage.used_usd, 0.004123456);
  assert.equal(usage.remaining_usd, 0.005876544);
});

test('upstream error events return a generic failure and keep the reported charge', async t => {
  const sse = 'data: {"usage":{"cost":0.002}}\n\n' +
    'event: error\ndata: ' + JSON.stringify({ error: { message: secret } }) + '\n\n';
  const f = await fixture(t, () => new Response(sse, { headers: { 'content-type': 'text/event-stream' } }));
  const { token } = await f.issue();
  const response = await f.complete(token, { stream: true });
  const text = await response.text();
  assert.match(text, /上游请求未能完成/);
  assert.ok(!text.includes(secret));
  assert.equal((await f.quota(token)).used_usd, 0.002);
});

test('concurrent requests return 429 and cancelling a stream still charges actual usage', async t => {
  let stream;
  const f = await fixture(t, () => new Response(new ReadableStream({
    start(controller) {
      stream = controller;
      controller.enqueue(new TextEncoder().encode('data: {"choices":[]}\n\n'));
    },
  }), { headers: { 'content-type': 'text/event-stream' } }));
  const { token } = await f.issue();
  const first = await f.complete(token, { stream: true });
  const reader = first.body.getReader();
  await reader.read();
  assert.equal((await f.complete(token)).status, 429);
  assert.equal((await f.quota(token)).used_usd, 0);
  await reader.cancel();
  stream.enqueue(new TextEncoder().encode('data: {"usage":{"cost":0.01}}\n\ndata: [DONE]\n\n'));
  stream.close();
  await Promise.all(f.keep);
  assert.equal((await f.quota(token)).used_usd, 0.01);
  assert.equal((await f.complete(token)).status, 402);
  assert.equal(f.calls.length, 1);
});

test('falls back to priced cached and uncached tokens, blocks unaffordable work before dispatch', async t => {
  const f = await fixture(t, () => Response.json({ usage: { cost: null, prompt_tokens: 100, completion_tokens: 20,
    prompt_tokens_details: { cached_tokens: 50, cache_write_tokens: 10 } } }));
  const { token } = await f.issue({ limit_usd: 0.001 });
  assert.equal((await f.complete(token, { max_tokens: 1000 })).status, 402);
  assert.equal(f.calls.length, 0);
  assert.equal((await f.complete(token)).status, 200);
  assert.equal((await f.quota(token)).used_usd, 0.0001);
});

test('upstream rejection releases the reserve and never surfaces upstream credentials', async t => {
  const f = await fixture(t, () => Response.json({ error: secret }, { status: 429 }));
  const { token } = await f.issue();
  const reply = await f.complete(token);
  assert.equal(reply.status, 429);
  assert.ok(!(await reply.text()).includes(secret));
  assert.equal((await f.quota(token)).remaining_usd, 0.01);
  assert.equal((await f.complete(token)).status, 429);
  assert.equal(f.calls.length, 2);
});

test('quota endpoint supports browser CORS while admin stays non-CORS', async t => {
  const f = await fixture(t, null, { CORS_ORIGIN: 'https://pass.feiyuz123.com' });
  const { token } = await f.issue({ plan: '主力档 · Pro', limit_usd: 8.5 });
  const env = { DB: f.DB, OPENROUTER_API_KEY: secret, ADMIN_SECRET: admin, CORS_ORIGIN: 'https://pass.feiyuz123.com' };
  const app = createWorker();
  const preflight = await app.fetch(new Request('http://localhost/v1/quota', {
    method: 'OPTIONS',
    headers: { origin: 'https://pass.feiyuz123.com' },
  }), env);
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://pass.feiyuz123.com');
  assert.match(preflight.headers.get('access-control-allow-headers') || '', /Authorization/);

  const ok = await app.fetch(new Request('http://localhost/v1/quota', {
    headers: { authorization: 'Bearer ' + token, origin: 'https://pass.feiyuz123.com' },
  }), env);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(ok.headers.get('access-control-allow-origin'), 'https://pass.feiyuz123.com');
  assert.equal((await ok.json()).plan, '主力档 · Pro');

  const blocked = await app.fetch(new Request('http://localhost/v1/quota', {
    headers: { authorization: 'Bearer ' + token, origin: 'https://evil.example' },
  }), env);
  assert.equal(blocked.headers.get('access-control-allow-origin'), null);

  const adminRes = await app.fetch(new Request('http://localhost/admin/tokens', {
    headers: { authorization: 'Bearer ' + admin, origin: 'https://pass.feiyuz123.com' },
  }), env);
  assert.equal(adminRes.headers.get('access-control-allow-origin'), null);
});

test('upstream redirects are rejected without following', async t => {
  const f = await fixture(t, () => new Response(null, { status: 302, headers: { location: 'https://evil.example' } }));
  const { token } = await f.issue();
  assert.equal((await f.complete(token)).status, 502);
  assert.equal((await f.quota(token)).remaining_usd, 0.01);
  assert.deepEqual(f.requests.map(({ options }) => options.redirect), ['manual', 'manual']);
});

test('routes each direct provider to its official endpoint with a stripped model ID and its own bearer key', async t => {
  const routes = [
    [deepSeek, 'https://api.deepseek.com/v1', 'DEEPSEEK_API_KEY'],
    ['deepseek/deepseek-reasoner', 'https://api.deepseek.com/v1', 'DEEPSEEK_API_KEY'],
    ['moonshot/kimi-k2.5', 'https://api.moonshot.cn/v1', 'MOONSHOT_API_KEY'],
    ['zhipu/glm-5', 'https://open.bigmodel.cn/api/paas/v4', 'ZHIPU_API_KEY'],
    ['qwen/qwen3-coder-plus', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'DASHSCOPE_API_KEY'],
    ['minimax/MiniMax-M2.5', 'https://api.minimaxi.com/v1', 'MINIMAX_API_KEY'],
    ['zhipu/custom-coding-model', 'https://open.bigmodel.cn/api/paas/v4', 'ZHIPU_API_KEY'],
  ];
  const env = Object.fromEntries(routes.map(([, , secretName]) => [secretName, 'test-' + secretName]));
  const f = await fixture(t, () => Response.json({ choices: [], usage: { prompt_tokens: 80, completion_tokens: 20 } }), {
    ...env, OPENROUTER_API_KEY: undefined, ALLOWED_MODELS: routes.map(([id]) => id).join(','),
  });
  const { token } = await f.issue();
  const { data } = await (await f.call('/v1/models', token)).json();
  assert.deepEqual(data.map(model => model.id), routes.map(([id]) => id));
  assert.equal(f.requests.length, 0);
  for (const model of data) {
    assert.equal(typeof model.name, 'string');
    assert.ok(model.context_length >= model.max_completion_tokens && model.max_completion_tokens > 0);
    assert.equal(typeof model.vision, 'boolean');
    assert.equal(typeof model.tools, 'boolean');
    assert.ok(!('prices' in model));
  }
  assert.equal(data[2].vision, true);
  assert.equal(data[5].vision, false);
  assert.equal(data.at(-1).context_length, 32_768);
  for (const [id] of routes) {
    const response = await f.complete(token, { model: id });
    assert.equal(response.status, 200, await response.text());
  }
  assert.deepEqual(f.requests.map(({ url, options }) => [
    url, options.headers.authorization, JSON.parse(options.body).model, options.redirect,
  ]), routes.map(([id, url, secretName]) => [
    url + '/chat/completions', 'Bearer ' + env[secretName], id.split('/')[1], 'manual',
  ]));
  assert.ok(f.calls.every(body => body.stream_options === undefined));
});

test('model discovery intersects subscription scope and keys before consulting OpenRouter', async t => {
  const allowed = [deepSeek, grok, 'zhipu/glm-5'].join(',');
  const scenarios = [
    { keys: { DEEPSEEK_API_KEY: 'deepseek-test', OPENROUTER_API_KEY: undefined }, ids: [deepSeek], fetches: 0 },
    { keys: { DEEPSEEK_API_KEY: '  ' }, ids: [grok], fetches: 1 },
    { keys: { DEEPSEEK_API_KEY: 'deepseek-test' }, scope: [deepSeek], ids: [deepSeek], fetches: 0 },
    { keys: { OPENROUTER_API_KEY: undefined }, ids: [], fetches: 0 },
  ];
  for (const { keys, scope, ids, fetches } of scenarios) {
    const f = await fixture(t, null, { ALLOWED_MODELS: allowed, ...keys });
    const { token } = await f.issue({ models: scope });
    const response = await f.call('/v1/models', token);
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).data.map(model => model.id), ids);
    assert.equal((await f.complete(token, { model: 'zhipu/glm-5' })).status, scope ? 403 : 503);
    assert.deepEqual(f.requests.map(({ url }) => url), fetches ? ['https://openrouter.ai/api/v1/models'] : []);
    assert.equal((await f.quota(token)).remaining_usd, 0.01);
  }
});

test('DeepSeek streams request usage and settle native hit/miss, detailed cache counts, and explicit stream options', async t => {
  const usage = [
    { prompt_cache_hit_tokens: 800, prompt_cache_miss_tokens: 200, completion_tokens: 100,
      prompt_tokens_details: { cached_tokens: 0 }, cost: 0.009 },
    { prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 800 }, completion_tokens: 100 },
    { prompt_tokens: 1000, prompt_cache_miss_tokens: 200, completion_tokens: 100 },
  ];
  const f = await fixture(t, () => new Response(
    'data: {"choices":[],"usage":{"cost":0.009}}\n\ndata: ' + JSON.stringify({ choices: [], usage: usage.shift() }) +
      '\n\ndata: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  ), { ALLOWED_MODELS: deepSeek, DEEPSEEK_API_KEY: 'deepseek-test', OPENROUTER_API_KEY: undefined });
  const { token } = await f.issue();
  const stream = { model: deepSeek, stream: true };
  const cost = 0.0001848; // 200 × $0.30, 800 × $0.006, 100 × $1.20 per million.
  const options = [undefined, { extension: 'keep' }, { include_usage: false }];
  for (const [index, stream_options] of options.entries()) {
    const response = await f.complete(token, { ...stream, stream_options });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /\[DONE\]/);
    assert.equal((await f.quota(token)).used_usd, Number((cost * (index + 1)).toFixed(9)));
  }
  assert.deepEqual(f.calls.map(body => body.stream_options), [
    { include_usage: true }, { extension: 'keep', include_usage: true }, { include_usage: false },
  ]);
});

test('Qwen settles by actual context tier and discounts explicitly cached tokens', async t => {
  const model = 'qwen/qwen3.7-plus';
  const f = await fixture(t, () => Response.json({ choices: [], usage: {
    prompt_tokens: 300_000, completion_tokens: 200,
    prompt_tokens_details: { cached_tokens: 100_000, cache_creation_input_tokens: 50_000 },
  } }), { ALLOWED_MODELS: model, DASHSCOPE_API_KEY: 'dashscope-test' });
  const { token } = await f.issue({ limit_usd: 1 });
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'a'.repeat(300_000),
    cache_control: { type: 'ephemeral' } }] }];
  assert.equal((await f.complete(token, { model, messages })).status, 200);
  // For context over 256K, the CNY rates per million are ¥6 / 0.6 / 7.5 / 24.
  const expected = (150_000 * 6 + 100_000 * 0.6 + 50_000 * 7.5 + 200 * 24) / 7.25e6;
  assert.equal((await f.quota(token)).used_usd, Number(expected.toFixed(9)));
});

test('DeepSeek and Grok reserve and settle against one subscription USD balance', async t => {
  const f = await fixture(t, (body, url) => Response.json({
    choices: [],
    usage: url.startsWith('https://openrouter.ai/')
      ? { cost: '0.003123456', prompt_tokens: 1, completion_tokens: 1 }
      : { prompt_tokens: 1000, completion_tokens: 100, prompt_cache_hit_tokens: 800, prompt_cache_miss_tokens: 200 },
  }), { ALLOWED_MODELS: undefined, DEEPSEEK_API_KEY: 'deepseek-test' });
  const { token } = await f.issue({ limit_usd: 0.0035 });
  assert.deepEqual((await (await f.call('/v1/models', token)).json()).data.map(model => model.id),
    [deepSeek, 'deepseek/deepseek-v4-pro', grok]);
  assert.equal((await f.complete(token, { model: deepSeek })).status, 200);
  assert.equal((await f.complete(token, { model: grok })).status, 200);
  const quota = await f.quota(token);
  assert.equal(quota.used_usd, 0.003308256);
  assert.equal(quota.remaining_usd, 0.000191744);
  assert.equal((await f.complete(token, { model: grok })).status, 402);
  assert.deepEqual(f.calls.map(body => body.model), ['deepseek-flash', grok]);
  assert.deepEqual(f.requests.map(({ url }) => url), [
    'https://openrouter.ai/api/v1/models', 'https://api.deepseek.com/v1/chat/completions',
    'https://openrouter.ai/api/v1/chat/completions',
  ]);
});

test('a direct upstream redirect hides the URL and response body and releases the reserved amount', async t => {
  const directKey = 'direct-secret';
  const f = await fixture(t, () => new Response(directKey, {
    status: 307, headers: { location: 'https://evil.example/' + directKey },
  }), { ALLOWED_MODELS: deepSeek, DEEPSEEK_API_KEY: directKey });
  const { token } = await f.issue();
  const reply = await f.complete(token, { model: deepSeek });
  assert.equal(reply.status, 502);
  assert.equal(reply.headers.get('location'), null);
  assert.ok(!(await reply.text()).includes(directKey));
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].options.redirect, 'manual');
  assert.equal((await f.quota(token)).remaining_usd, 0.01);
});

test('vendor wildcards expand latest catalog models cleanly and allow OpenRouter fallback', async t => {
  const DB = sqliteLedger();
  t.after(() => DB.close());
  const app = createWorker(async (url) => {
    if (url.endsWith('/models')) {
      return Response.json({
        data: [
          { id: 'z-ai/glm-5.4', name: 'GLM 5.4', created: 200, context_length: 200000, pricing: prices },
          { id: 'z-ai/glm-5.3', name: 'GLM 5.3', created: 100, context_length: 200000, pricing: prices },
          { id: 'z-ai/glm-5.3:tee', name: 'GLM 5.3 TEE', created: 150, context_length: 200000, pricing: prices },
          { id: 'qwen/qwen4-max', name: 'Qwen4 Max', created: 300, context_length: 200000, pricing: prices },
          { id: 'openai/gpt-5.2', name: 'GPT 5.2', created: 400, context_length: 200000, pricing: prices },
        ],
      });
    }
    return Response.json({ choices: [], usage: { cost: 0.001 } });
  });
  const env = { DB, OPENROUTER_API_KEY: secret, ADMIN_SECRET: admin, ALLOWED_MODELS: 'z-ai/*,qwen/*' };
  const issued = await (await app.fetch(new Request('http://localhost/admin/tokens', {
    method: 'POST', headers: { authorization: 'Bearer ' + admin },
    body: JSON.stringify({ plan: 'All', limit_usd: 1, days: 30 }),
  }), env)).json();
  const list = await (await app.fetch(new Request('http://localhost/v1/models', {
    headers: { authorization: 'Bearer ' + issued.token },
  }), env)).json();
  assert.deepEqual(list.data.map(m => m.id), ['qwen/qwen4-max', 'z-ai/glm-5.4', 'z-ai/glm-5.3']);
  const ok = await app.fetch(new Request('http://localhost/v1/chat/completions', {
    method: 'POST', headers: { authorization: 'Bearer ' + issued.token },
    body: JSON.stringify({ model: 'qwen/qwen4-max', messages: [{ role: 'user', content: 'hi' }], max_tokens: 16 }),
  }), env);
  assert.equal(ok.status, 200);
  const denied = await app.fetch(new Request('http://localhost/v1/chat/completions', {
    method: 'POST', headers: { authorization: 'Bearer ' + issued.token },
    body: JSON.stringify({ model: 'openai/gpt-5.2', messages: [{ role: 'user', content: 'hi' }], max_tokens: 16 }),
  }), env);
  assert.equal(denied.status, 403);
});

test('fx endpoint returns live USD/CNY rate with CORS and caches result', async t => {
  const DB = sqliteLedger();
  t.after(() => DB.close());
  let hits = 0;
  const app = createWorker(async (url) => {
    hits++;
    assert.match(url, /frankfurter/);
    return Response.json({ base: 'USD', date: '2026-12-29', rates: { CNY: 6.6726 } });
  });
  const env = { DB, CORS_ORIGIN: 'https://biscuit.feiyuz123.com' };
  const res1 = await app.fetch(new Request('http://localhost/v1/fx', {
    headers: { origin: 'https://biscuit.feiyuz123.com' },
  }), env);
  assert.equal(res1.status, 200);
  assert.equal(res1.headers.get('access-control-allow-origin'), 'https://biscuit.feiyuz123.com');
  const data = await res1.json();
  assert.equal(data.rate, 6.6726);
  assert.equal(data.live, true);
  await app.fetch(new Request('http://localhost/v1/fx'), env);
  assert.equal(hits, 1);
});

const siteOrigin = 'https://biscuit.feiyuz123.com';
const afdian = { AFDIAN_USER_ID: 'creator+fixture', AFDIAN_API_TOKEN: 'afdian-api-fixture', AFDIAN_PLAN_STARTER: 'tier / starter' };
const creem = { CREEM_API_KEY: 'creem-api-fixture', CREEM_WEBHOOK_SECRET: 'creem-hook-fixture', CREEM_PRODUCT_PRO: 'prod_pro' };

function paymentFixture(t, settings, fetcher) {
  const db = sqliteLedger();
  t.after(() => db.close());
  const env = { DB: db, ADMIN_SECRET: admin, CORS_ORIGIN: siteOrigin, ...settings };
  const app = createWorker(fetcher);
  const call = (path, { method, data, raw, headers = {} } = {}) => {
    const body = raw ?? (data === undefined ? undefined : JSON.stringify(data));
    return app.fetch(new Request('https://gateway.example' + path, {
      method: method ?? (body === undefined ? 'GET' : 'POST'),
      headers: { origin: siteOrigin, ...headers }, body,
    }), env, {});
  };
  return { db, call };
}

async function createOrder(fixture, plan_key) {
  const response = await fixture.call('/v1/orders', { data: { plan_key } });
  assert.equal(response.status, 201);
  assert.equal(response.headers.get('access-control-allow-origin'), siteOrigin);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  return response.json();
}

const claimFields = ({ order_id, claim_secret }) => ({ order_id, claim_secret });
const claim = async (fixture, order) => fixture.call('/v1/orders/claim', { data: claimFields(order) });

test('public plans, CORS, and unavailable checkout configuration', async t => {
  const f = paymentFixture(t, { CREEM_API_KEY: 'incomplete', CREEM_PRODUCT_PRO: 'prod_pro' });
  const response = await f.call('/v1/plans');
  assert.equal(response.headers.get('access-control-allow-origin'), siteOrigin);
  assert.equal(response.headers.get('vary'), 'Origin');
  const data = await response.json();
  assert.equal(data.provider, null);
  assert.equal(data.checkout_enabled, false);
  assert.deepEqual(data.plans.map(plan => [plan.plan_key, plan.plan_name, plan.cny_fen, plan.limit_usd, plan.days]), [
    ['starter', '轻量档 · Starter', 1900, 2, 30], ['pro', '主力档 · Pro', 4900, 5.3, 30], ['max', '重度档 · Max', 9900, 11, 30],
  ]);
  for (const path of ['/v1/plans', '/v1/orders', '/v1/orders/claim']) {
    const options = await f.call(path, { method: 'OPTIONS' });
    assert.equal(options.status, 204);
    assert.equal(options.headers.get('access-control-allow-origin'), siteOrigin);
    const blocked = await f.call(path, { method: 'OPTIONS', headers: { origin: 'https://other.example' } });
    assert.equal(blocked.headers.get('access-control-allow-origin'), null);
    if (path !== '/v1/plans') assert.match(options.headers.get('access-control-allow-headers'), /Content-Type/);
  }
  const missing = await f.call('/v1/orders', { data: { plan_key: 'starter' } });
  assert.equal(missing.status, 503);
  assert.match((await missing.json()).error.message, /在线支付渠道尚未配置/);
  assert.equal((await f.call('/v1/orders', { data: { plan_key: 'other' } })).status, 400);
  assert.equal((await f.call('/v1/orders')).status, 405);
});

test('Afdian order URL, secret hash, expiration, and manual one-time claim under contention', async t => {
  const f = paymentFixture(t, { ...afdian, ...creem });
  const plans = await (await f.call('/v1/plans')).json();
  assert.equal(plans.checkout_enabled, true);
  assert.equal(plans.provider, 'afdian');
  assert.deepEqual(plans.plans.map(plan => plan.checkout_available), [true, false, false]);
  const order = await createOrder(f, 'starter');
  const checkout = new URL(order.checkout_url);
  assert.equal(checkout.origin + checkout.pathname, 'https://afdian.com/order/create');
  assert.deepEqual(Object.fromEntries(checkout.searchParams), {
    user_id: afdian.AFDIAN_USER_ID, plan_id: afdian.AFDIAN_PLAN_STARTER,
    remark: order.order_id, custom_order_id: order.order_id,
  });
  assert.ok(!order.checkout_url.includes(order.claim_secret));
  const stored = await f.db.prepare('SELECT * FROM orders WHERE id = ?').bind(order.order_id).first();
  assert.equal(stored.claim_secret_hash, createHash('sha256').update(order.claim_secret).digest('hex'));
  assert.equal(stored.expires_at - stored.created_at, 7_200_000);
  assert.equal(Date.parse(order.expires_at), stored.expires_at);
  assert.equal((await claim(f, { ...order, claim_secret: '0'.repeat(64) })).status, 404);
  assert.deepEqual(await (await claim(f, order)).json(), { status: 'pending' });

  const request = { data: { order_id: order.order_id, external_order_id: 'manual-receipt' } };
  const unauthorized = await f.call('/admin/orders/fulfill', request);
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.headers.get('access-control-allow-origin'), null);
  request.headers = { authorization: 'Bearer ' + admin };
  for (const response of await Promise.all([f.call('/admin/orders/fulfill', request), f.call('/admin/orders/fulfill', request)])) {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('access-control-allow-origin'), null);
    assert.deepEqual(await response.json(), { order_id: order.order_id, status: 'paid' });
  }

  const [first, second] = await Promise.all(Array.from({ length: 2 }, async () => (await claim(f, order)).json()));
  const issued = [first, second].find(value => value.token);
  assert.match(issued.token, /^biscuit_[0-9a-f]{64}$/);
  assert.equal(issued.limit_usd, 2);
  assert.equal(issued.plan, '轻量档 · Starter');
  assert.equal(issued.plan_key, 'starter');
  assert.equal(issued.status, 'claimed');
  assert.equal([first, second].filter(value => value.token).length, 1);
  assert.deepEqual(await (await claim(f, order)).json(), { status: 'claimed', token: null });
  const quota = await (await f.call('/v1/quota', { headers: { authorization: 'Bearer ' + issued.token } })).json();
  assert.equal(quota.status, 'active');
  assert.equal(quota.expires_at, issued.expires_at);
  assert.equal((await f.db.prepare('SELECT COUNT(*) AS count FROM subscriptions').bind().first()).count, 1);
  assert.equal((await f.db.prepare('SELECT issued_token FROM orders WHERE id = ?').bind(order.order_id).first()).issued_token, null);

  const expired = await createOrder(f, 'starter');
  await f.db.prepare('UPDATE orders SET expires_at = 0 WHERE id = ?').bind(expired.order_id).run();
  assert.deepEqual(await (await claim(f, expired)).json(), { status: 'expired' });
  assert.equal((await f.call('/admin/orders/fulfill', { ...request, data: { order_id: expired.order_id } })).status, 409);
});

test('Creem checkout and raw-body HMAC webhook validate amount and deduplicate receipts', async t => {
  let sent;
  const f = paymentFixture(t, creem, async (url, options) => {
    assert.equal(url, 'https://api.creem.io/v1/checkouts');
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'manual');
    assert.equal(options.headers['x-api-key'], creem.CREEM_API_KEY);
    assert.ok(options.signal instanceof AbortSignal);
    sent = JSON.parse(options.body);
    return Response.json({ checkout_url: 'https://www.creem.io/payment/prod_pro' });
  });
  const order = await createOrder(f, 'pro');
  assert.equal(order.provider, 'creem');
  assert.deepEqual(sent, { product_id: 'prod_pro', request_id: order.order_id, metadata: { biscuit_order_id: order.order_id } });
  const object = {
    id: 'ch_fixture', request_id: order.order_id, metadata: { biscuit_order_id: order.order_id },
    order: { id: 'ord_fixture', product: 'prod_pro', amount: 4900, amount_paid: 4900, currency: 'CNY', status: 'paid' },
  };
  const raw = () => JSON.stringify({ eventType: 'checkout.completed', object }, null, 2);
  const sign = value => createHmac('sha256', creem.CREEM_WEBHOOK_SECRET).update(value).digest('hex');
  const webhook = (body, signature = sign(body)) => f.call('/webhooks/creem', { raw: body, headers: { 'creem-signature': signature } });
  const tampered = await webhook(raw() + ' ', sign(raw()));
  assert.equal(tampered.status, 401);
  assert.equal(tampered.headers.get('access-control-allow-origin'), null);
  assert.equal((await f.call('/webhooks/creem', { method: 'OPTIONS' })).headers.get('access-control-allow-origin'), null);
  object.order.amount_paid = 4899;
  assert.equal((await webhook(raw())).status, 400);
  assert.deepEqual(await (await claim(f, order)).json(), { status: 'pending' });
  Object.assign(object.order, { currency: 'USD', amount: 700, amount_paid: 700, fx_currency: 'CNY', fx_amount_paid: 4899 });
  assert.equal((await webhook(raw())).status, 400);
  object.order.fx_currency = 'EUR';
  object.order.fx_amount_paid = 5000;
  assert.equal((await webhook(raw())).status, 400);
  object.order.fx_currency = 'CNY';
  delete object.metadata;
  for (const response of await Promise.all([webhook(raw()), webhook(raw())])) {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('access-control-allow-origin'), null);
  }
  const claimed = await (await claim(f, order)).json();
  assert.equal(claimed.limit_usd, 5.3);
  assert.equal((await webhook(raw())).status, 200);

  object.request_id = (await createOrder(f, 'pro')).order_id;
  assert.equal((await webhook(raw())).status, 409);
  assert.equal((await f.db.prepare('SELECT COUNT(*) AS count FROM subscriptions').bind().first()).count, 1);
});

test('Afdian verifies a signed query-order response before issuing and deduplicates payment', async t => {
  let payment;
  const notice = { data: { order: { out_trade_no: '20261230-fixture', status: 2, total_amount: '999.00' } } };
  const f = paymentFixture(t, afdian, async (url, options) => {
    assert.equal(url, 'https://afdian.com/api/open/query-order');
    assert.equal(options.redirect, 'manual');
    assert.equal(options.method, 'POST');
    const { user_id, params, ts, sign } = JSON.parse(options.body);
    assert.equal(user_id, afdian.AFDIAN_USER_ID);
    assert.equal(JSON.parse(params).out_trade_no, notice.data.order.out_trade_no);
    assert.equal(sign, createHash('md5').update(afdian.AFDIAN_API_TOKEN + 'params' + params + 'ts' + ts + 'user_id' + user_id).digest('hex'));
    return Response.json({ ec: 200, data: { list: [payment] } });
  });
  const order = await createOrder(f, 'starter');
  payment = { out_trade_no: notice.data.order.out_trade_no, custom_order_id: order.order_id,
    total_amount: '19.00', plan_id: afdian.AFDIAN_PLAN_STARTER, status: 1 };
  const webhook = () => f.call('/webhooks/afdian', { data: notice });
  assert.equal((await webhook()).status, 400);
  payment.status = 2;
  payment.total_amount = '18.99';
  assert.equal((await webhook()).status, 400);
  assert.deepEqual(await (await claim(f, order)).json(), { status: 'pending' });
  payment.total_amount = '19.00';
  for (const response of await Promise.all([webhook(), webhook()])) {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('access-control-allow-origin'), null);
    assert.deepEqual(await response.json(), { ec: 200, em: '' });
  }
  assert.match((await (await claim(f, order)).json()).token, /^biscuit_/);
  assert.equal((await webhook()).status, 200);
  assert.equal((await f.db.prepare('SELECT COUNT(*) AS count FROM subscriptions').bind().first()).count, 1);
});

test('an issuance failure rolls back the paid transition and can be retried', async t => {
  const f = paymentFixture(t, afdian);
  const order = await createOrder(f, 'starter');
  await f.db.prepare("CREATE TRIGGER fail_issue BEFORE INSERT ON subscriptions BEGIN SELECT RAISE(ABORT, 'fixture'); END")
    .bind().run();
  const fulfill = () => f.call('/admin/orders/fulfill', { headers: { authorization: 'Bearer ' + admin },
    data: { order_id: order.order_id } });
  assert.equal((await fulfill()).status, 503);
  assert.deepEqual(await (await claim(f, order)).json(), { status: 'pending' });
  await f.db.prepare('DROP TRIGGER fail_issue').bind().run();
  assert.equal((await fulfill()).status, 200);
  assert.match((await (await claim(f, order)).json()).token, /^biscuit_/);
});

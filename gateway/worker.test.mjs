import assert from 'node:assert/strict';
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

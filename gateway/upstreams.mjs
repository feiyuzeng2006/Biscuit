export const defaultModels = [
  'deepseek/deepseek-flash', 'deepseek/deepseek-v4-pro', 'moonshot/kimi-k3.2-flash',
  'zhipu/glm-4.7', 'zhipu/glm-5', 'qwen/qwen3.7-plus', 'minimax/MiniMax-M4', 'x-ai/grok-4.7',
];

export const openRouter = {
  name: 'OpenRouter', url: 'https://openrouter.ai/api/v1', secret: 'OPENROUTER_API_KEY',
};

const directProviders = new Map([
  ['deepseek', { name: 'DeepSeek', url: 'https://api.deepseek.com/v1', secret: 'DEEPSEEK_API_KEY',
    fallback: 'deepseek/deepseek-v4-pro' }],
  ['moonshot', { name: 'Kimi', url: 'https://api.moonshot.cn/v1', secret: 'MOONSHOT_API_KEY',
    fallback: 'moonshot/kimi-k3.2-flash' }],
  ['zhipu', { name: '智谱', url: 'https://open.bigmodel.cn/api/paas/v4', secret: 'ZHIPU_API_KEY',
    fallback: 'zhipu/glm-5' }],
  ['qwen', { name: '阿里云百炼', url: 'https://dashscope.aliyuncs.com/compatible-mode/v1', secret: 'DASHSCOPE_API_KEY',
    fallback: 'qwen/qwen3.7-plus' }],
  ['minimax', { name: 'MiniMax', url: 'https://api.minimaxi.com/v1', secret: 'MINIMAX_API_KEY',
    fallback: 'minimax/MiniMax-M4' }],
]);

export function apiKey(upstream, env) {
  return env[upstream.secret]?.trim();
}

export function hasUpstreamKey(env) {
  return [...directProviders.values(), openRouter].some(upstream => apiKey(upstream, env));
}

export function routeFor(id) {
  const slash = id.indexOf('/');
  const provider = directProviders.get(id.slice(0, slash));
  return provider
    ? { upstream: provider, model: id.slice(slash + 1), direct: true }
    : { upstream: openRouter, model: id, direct: false };
}

// Reference rates per million tokens, stored as USD per token. CNY rates use ¥7.25/USD.
const usd = (input, read, write, output) => ({
  input: input / 1e6, read: read / 1e6, write: write / 1e6, output: output / 1e6, request: 0, image: 0,
});
const cny = (input, read, write, output) => usd(input / 7.25, read / 7.25, write / 7.25, output / 7.25);
const qwen = (input, output) => ({
  ...cny(input, input * 0.2, input * 1.25, output),
  explicitRead: (input * 0.1) / 7.25 / 1e6,
});
const model = (name, context_length, maxTokens, vision, prices, tiers) => ({
  name, context_length, maxTokens, vision, tools: true, prices, tiers,
});

// Rate tiers are checked in order; prices is the rate above those thresholds.
const directModels = new Map([
  ['deepseek/deepseek-flash', model('DeepSeek V4.1 Flash', 1_000_000, 384_000, true, usd(0.30, 0.006, 0.30, 1.20))],
  ['deepseek/deepseek-v4-pro', model('DeepSeek V4 Pro', 1_000_000, 384_000, false, usd(1.32, 0.044, 1.32, 3.96))],
  ['deepseek/deepseek-chat', model('DeepSeek Chat', 128_000, 8192, false, usd(0.28, 0.028, 0.28, 0.42))],
  ['deepseek/deepseek-reasoner', model('DeepSeek Reasoner', 128_000, 65_536, false, usd(0.28, 0.028, 0.28, 0.42))],
  ['moonshot/kimi-k3.2-flash', model('Kimi K3.2 Flash', 1_048_576, 131_072, true, cny(2, 0.04, 2, 8))],
  ['moonshot/kimi-k2.5', model('Kimi K2.5', 262_144, 32_768, true, cny(4, 0.7, 4, 21))],
  ['zhipu/glm-4.7', model('GLM-4.7', 200_000, 128_000, false, cny(4, 0.8, 4, 16), [
    { input: 31_999, output: 199, prices: cny(2, 0.4, 2, 8) },
    { input: 31_999, prices: cny(3, 0.6, 3, 14) },
  ])],
  ['zhipu/glm-5', model('GLM-5', 200_000, 128_000, false, cny(6, 1.5, 6, 22), [
    { input: 31_999, prices: cny(4, 1, 4, 18) },
  ])],
  ['qwen/qwen3.7-plus', model('Qwen3.7 Plus', 1_000_000, 131_072, true, qwen(6, 24), [
    { input: 256_000, prices: qwen(2, 8) },
  ])],
  ['qwen/qwen3.5-plus', model('Qwen3.5 Plus', 1_000_000, 65_536, true, qwen(4, 24), [
    { input: 128_000, prices: qwen(0.8, 4.8) },
    { input: 256_000, prices: qwen(2, 12) },
  ])],
  ['qwen/qwen3-coder-plus', model('Qwen3 Coder Plus', 1_000_000, 65_536, false, qwen(20, 200), [
    { input: 32_000, prices: qwen(4, 16) },
    { input: 128_000, prices: qwen(6, 24) },
    { input: 256_000, prices: qwen(10, 40) },
  ])],
  ['minimax/MiniMax-M4', model('MiniMax M4', 1_000_000, 131_072, true, usd(0.80, 0.05, 0.80, 3.10))],
  ['minimax/MiniMax-M2.5', model('MiniMax M2.5', 204_800, 131_072, false, cny(2.1, 0.21, 2.625, 8.4))],
]);

export function directModelIds(prefix) {
  return [...directModels.keys()].filter(id => id.startsWith(prefix));
}

export function directModel(id, upstream) {
  const known = directModels.get(id);
  if (known) return { id, object: 'model', ...known };
  return {
    id, object: 'model', name: id, context_length: 32_768, maxTokens: 8192,
    vision: false, tools: false, prices: directModels.get(upstream.fallback).prices,
  };
}

export function pricesFor(model, input, output) {
  return model.tiers?.find(tier => input <= tier.input && output <= (tier.output ?? Infinity))?.prices ?? model.prices;
}

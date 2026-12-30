# Biscuit 订阅网关

一张 Biscuit 订阅共用一份美元额度。Worker 直接调用 DeepSeek、月之暗面、智谱、阿里云百炼和 MiniMax 的 OpenAI 兼容 API，Grok 走 OpenRouter。D1 保存订阅 Token 的 SHA-256 摘要、模型范围、到期日和纳美元（10⁻⁹ 美元）用量。同一张订阅同时运行一个生成请求。

## 上游配置

| 模型前缀 | Worker Secret | 上游 API |
| --- | --- | --- |
| `deepseek/` | `DEEPSEEK_API_KEY` | `https://api.deepseek.com/v1` |
| `moonshot/` | `MOONSHOT_API_KEY` | `https://api.moonshot.cn/v1` |
| `zhipu/` | `ZHIPU_API_KEY` | `https://open.bigmodel.cn/api/paas/v4` |
| `qwen/` | `DASHSCOPE_API_KEY` | `https://dashscope.aliyuncs.com/compatible-mode/v1` |
| `minimax/` | `MINIMAX_API_KEY` | `https://api.minimaxi.com/v1` |
| 其他已列入白名单的前缀，例如 `x-ai/` | `OPENROUTER_API_KEY` | `https://openrouter.ai/api/v1` |

使用上游按量付费 API Key。每个上游可独立启用，只需设置该行 Secret。直连请求去掉前缀，例如 `zhipu/glm-5` 发往智谱时使用 `glm-5`。OpenRouter 保留完整模型 ID。

`ALLOWED_MODELS` 是逗号分隔的网关白名单。默认型号和 Wrangler 配置包括 DeepSeek V4.1 Flash／V4 Pro、Kimi K3.2 Flash、GLM-4.7／5、Qwen3.7 Plus、MiniMax M4 和 Grok 4.7。`GET /v1/models` 只列出当前订阅允许且网关已配置密钥的模型。只有存在启用的 OpenRouter 模型时才会拉取其实时目录，缓存五分钟。

直连目录的能力与费率在 [upstreams.mjs](./upstreams.mjs) 中维护。新增直连型号时，将完整 ID 加入白名单，可在 `directModels` 添加同名条目覆盖该厂商默认的能力和费率。扩充白名单前请先核对厂商当前目录及账号可用型号。表中也保留了历史型号的参考费率，例如 `deepseek/deepseek-chat`、`deepseek/deepseek-reasoner`、`moonshot/kimi-k2.5`、`qwen/qwen3-coder-plus`、`qwen/qwen3.5-plus` 和 `minimax/MiniMax-M2.5`。

官方目录与参考费率见 [DeepSeek 价格](https://api-docs.deepseek.com/quick_start/pricing/)、[Kimi 价格](https://platform.kimi.com/docs/pricing/chat)、[智谱定价](https://open.bigmodel.cn/pricing)、[阿里云百炼模型价格](https://help.aliyun.com/zh/model-studio/model-pricing) 和 [MiniMax 价格](https://platform.minimax.io/docs/pricing/overview)。

## Cloudflare 配置和签发

本项目的 `wrangler.toml` 已设置 D1、`api.feiyuz123.com` 自定义域名和网页源 `https://pass.feiyuz123.com`。挂载新实例时，先创建 D1 并用该实例的数据库 ID 和域名更新配置，再应用迁移。

```sh
npx wrangler d1 create biscuit-subscriptions
npx wrangler d1 migrations apply DB --remote
```

用 Cloudflare Worker 的 Secrets 设置随机的 `ADMIN_SECRET` 和要启用的上游 Key，再发布 Worker。已有实例也可用 `npx wrangler secret put DEEPSEEK_API_KEY` 等命令，从 Wrangler 提示输入对应凭据。确认目标网络可以连接网关并保持 SSE 连接。 [D1 迁移](https://developers.cloudflare.com/d1/reference/migrations/) · [Worker 自定义域名](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)

把管理员凭据作为 Bearer Token 请求签发。下面签发一张主力档订阅，开通后 30 天可用 $5.30。

```sh
curl --fail-with-body https://api.feiyuz123.com/admin/tokens \
  -H "Authorization: Bearer ${ADMIN_SECRET:?set ADMIN_SECRET}" \
  -H 'Content-Type: application/json' \
  -d '{"plan":"主力档 · Pro","limit_usd":5.30,"days":30}'
```

把签发时返回的 `token` 安全交给订阅用户，并让用户在 Biscuit 中填写 `https://api.feiyuz123.com/v1`。签发时可用 `models` 数组进一步限制模型。已有订阅的余额和到期时间继续生效。未指定模型的订阅随网关白名单更新，指定了模型的订阅使用原范围与新白名单的交集。管理员可用 `GET /admin/tokens` 查看额度与范围，也可用 `POST /admin/tokens/revoke` 提交 `{"id":"订阅 ID"}` 吊销。

网页版使用 `GET /v1/quota`。通过 `CORS_ORIGIN` 设置允许的网页源，多个源用逗号分隔。留空时，额度接口允许跨域查询。管理接口保持非跨域。

## 在线支付

套餐价格为 Starter ¥19 / $2.00、Pro ¥49 / $5.30、Max ¥99 / $11.00，均在签发后 30 天到期。从 `gateway/` 应用 `migrations/0002_orders.sql` 后再部署。

```sh
npx wrangler d1 migrations apply DB --remote
```

在 Wrangler 提示中逐项输入凭据和已启用套餐的 ID。未配置的套餐不接受在线订单。两个渠道都配置时，结账优先使用爱发电。

**爱发电**。创建三个对应价格的方案，填写创作者用户 ID、API Token、方案 ID。将爱发电的订单 Webhook 指向 `https://api.feiyuz123.com/webhooks/afdian`。Worker 会用签名后的官方查询核对付款状态、金额和订单留言。发布前用真实的轻量档小额订单确认 checkout 链接携带的订单 ID 出现在查询结果的 `remark` 或 `custom_order_id` 中。 [爱发电开发者文档](https://guide.afdian.com/creator/developer)

```sh
npx wrangler secret put AFDIAN_USER_ID
npx wrangler secret put AFDIAN_API_TOKEN
npx wrangler secret put AFDIAN_PLAN_STARTER
npx wrangler secret put AFDIAN_PLAN_PRO
npx wrangler secret put AFDIAN_PLAN_MAX
```

**Creem**。创建单次付费商品，填写 API Key、Webhook 签名密钥和商品 ID。Webhook 指向 `https://api.feiyuz123.com/webhooks/creem`，订阅 `checkout.completed`。Creem 商品定价使用 USD 或 EUR。客户以人民币结算时，网关使用签名事件中的 `fx_currency: CNY` 和 `fx_amount_paid`，以人民币分核对实际付款。发布前验证该账号的结账页能以 CNY 结算，并且签名事件中的实付金额达到所选档位价格。 [Creem 商品 API](https://docs.creem.io/api-reference/endpoint/create-product) · [Creem Webhooks](https://docs.creem.io/code/webhooks)

```sh
npx wrangler secret put CREEM_API_KEY
npx wrangler secret put CREEM_WEBHOOK_SECRET
npx wrangler secret put CREEM_PRODUCT_STARTER
npx wrangler secret put CREEM_PRODUCT_PRO
npx wrangler secret put CREEM_PRODUCT_MAX
```

设置生产 `ADMIN_SECRET`（如果已有则沿用）和至少一个上游密钥后执行 `npx wrangler deploy`。确认 `https://api.feiyuz123.com/v1/plans` 的 `checkout_enabled` 与各档位的 `checkout_available` 符合预期。桌面与网页都会在各自窗口轮询原订单，付款后自动领取兑换码。请在下单后两小时内付款并领取。兑换码只由领取接口返回一次，领取后会清除订单行中的明文。

手工核实已收款时，用订单 ID 调用管理员接口。支付流水号可省略。客户端可继续轮询并领取同一订单。

```sh
curl --fail-with-body https://api.feiyuz123.com/admin/orders/fulfill \
  -H "Authorization: Bearer ${ADMIN_SECRET:?set ADMIN_SECRET}" \
  -H 'Content-Type: application/json' \
  -d '{"order_id":"替换为订单 UUID","external_order_id":"替换为支付流水号"}'
```

## 额度结算

网关根据输入和输出上限原子预留额度。余额不足返回 402，同一 Token 有生成请求在途时返回 429，明确的上游 HTTP 拒绝释放预留。网关出站使用手动重定向模式，拒绝上游 3xx，返回 UTF-8 JSON。

直连请求以 API 返回的实际 Token 计数按目录美元费率结算。流式请求默认加上 `stream_options.include_usage: true`，客户端可以显式设置该字段。结算按普通输入、缓存命中、缓存写入、输出分别计费，兼容 DeepSeek 的 `prompt_cache_hit_tokens` 与 `prompt_cache_miss_tokens`，以及 OpenAI 兼容的缓存明细。费率依据官方标准价，人民币报价以 ¥7.25/USD 折算，DeepSeek 采用标准高峰费率。账单可能因官方活动、时段优惠或账号折扣而不同。

OpenRouter 优先按其响应中的 `usage.cost` 实扣，缺少该字段时按用量和目录费率估算。上游欠缺用量时保留预留金额。请求异常终止的租约五分钟后可继续请求。实际费用超过预留时，账本记录全额，余额耗尽后停止接受新请求。 [OpenRouter 用量统计](https://openrouter.ai/docs/cookbook/administration/usage-accounting)

## 本地运行和测试

Node.js 22.13+ 使用内置 SQLite 运行同一套 SQL。在环境中设置 `ADMIN_SECRET` 和上表至少一个上游 Key，从 `gateway/` 运行 `npm start`，网关监听 `http://127.0.0.1:8787/v1`。可通过 `ALLOWED_MODELS`、`CORS_ORIGIN`、`PORT` 和 `LEDGER_PATH` 调整配置。使用 Wrangler 本地模拟时，配置 `.dev.vars` 后先执行 `npx wrangler d1 migrations apply DB --local`，然后运行 `npx wrangler dev`。

`npm test` 使用模拟上游和 SQLite，在离线环境即可执行。

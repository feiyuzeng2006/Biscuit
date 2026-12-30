# Biscuit Pass 网页

沿用 Feiyu 博客的字体、单列布局、FluidHover 弹簧高亮和圆形波纹主题切换。页面展示一张卡可接入的 DeepSeek、Kimi、智谱 GLM、通义 Qwen、MiniMax 和经 OpenRouter 转发的 xAI Grok。各模型共用美元额度。

所有套餐均有效 30 天。下面的费用比例以页面参考汇率 ¥7.25/USD 估算。

| 套餐 | 价格 | 美元额度 | 上游额度 / 维护费 |
| --- | --- | --- | --- |
| 轻量档 Starter | ¥19 | $2.00 | 约 76% / 24% |
| 主力档 Pro | ¥49 | $5.30 | 约 78% / 22% |
| 重度档 Max | ¥99 | $11.00 | 约 81% / 19% |

点选套餐会更新账本。已有 Token 的用户可在浏览器直接查询实时余额。FAQ 说明按量计费、Prompt Caching、自带 Key 和开通后 24 小时内的退款条件。

## 本地预览

在仓库根目录运行 `python3 -m http.server 4175`，然后访问 `http://127.0.0.1:4175/pass-web/`。如需在本地页面实查额度，可为测试网关的 `CORS_ORIGIN` 加入 `http://127.0.0.1:4175`。

## Cloudflare Pages

Cloudflare Pages 的站点根目录指向 `pass-web/` 即可，无需构建。正式网页 `https://pass.feiyuz123.com` 已对应网关 `CORS_ORIGIN`，表单默认请求 `https://api.feiyuz123.com/v1/quota`。另建实例时，可修改 `index.html` 中 `#gw-url` 的 `placeholder`，并在网关配置相应的网页源。 [网关配置说明](../gateway/README.md)

# Biscuit 下载镜像

`dl.feiyuz123.com` 通过 Cloudflare Worker 从私有 R2 bucket `biscuit-downloads` 流式读取发行文件。支持 HEAD、单段字节范围、ETag 和断点续传。安装文件使用附件响应，`get.sh` 和 `SHA256SUMS` 使用 UTF-8 纯文本。网站通过公开清单定位版本化链接。清单或对应平台的安装包未就绪时保留 GitHub Releases 链接。

## 首次发布

从仓库根目录执行。现有 bucket 可直接复用。

```sh
(cd dl-worker && npx wrangler r2 bucket create biscuit-downloads)
(cd dl-worker && npx wrangler deploy)
(cd site && npx wrangler deploy)
```

使用 Wrangler 登录的 Cloudflare 账号，或通过环境提供 `CLOUDFLARE_ACCOUNT_ID` 和有 Workers 发布、域名路由和 R2 操作权限的 `CLOUDFLARE_API_TOKEN`。Worker 运行时通过绑定 `DOWNLOADS` 读取 bucket。

## 上传新版本

从仓库根目录执行其中一个命令。目录模式支持 AppImage、deb、exe、dmg。版本通常从文件名提取，也可以传 `--version 0.96.0`。GitHub 模式需要能读取本仓库 Actions 工件的 `gh` 登录，读取 `feiyu-linux-x64` 和 `feiyu-windows-x64`。

```sh
node scripts/publish_r2.mjs /absolute/path/to/installers --version 0.96.0
node scripts/publish_r2.mjs --run-id GITHUB_ACTIONS_RUN_ID
```

发布器上传所有安装包及 `SHA256SUMS`、`get.sh` 至 `v<version>/` 和 `latest/`，最后写入 `latest/manifest.json`。版本化对象使用长期缓存，同一版本号请只发布同一批文件。清单提供版本、文件名、SHA-256 和字节数。

```sh
curl -fsS https://dl.feiyuz123.com/latest/manifest.json
curl -I https://dl.feiyuz123.com/latest/Biscuit-0.96.0.AppImage
curl -fsS -D - -H 'Range: bytes=0-255' \
  https://dl.feiyuz123.com/v0.96.0/Biscuit-0.96.0.AppImage -o /dev/null
```

本地运行 `npm test` 验证下载协议。 [Cloudflare R2 Worker API](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/) · [Wrangler R2 命令](https://developers.cloudflare.com/workers/wrangler/commands/r2/)

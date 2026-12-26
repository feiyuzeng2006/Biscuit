# 桌面安装包镜像发布

## 使用现有免费镜像

预览构建在支持应用内安装的环境中提供「免费镜像 gh-proxy.com」选项，默认关闭。使用本地新版脚本时，可以执行 `BISCUIT_UPDATE_MIRROR=gh-proxy bash get.sh`。已配置镜像列表时优先遵循该列表。

支持 HTTPS 基址但尚不认识简写的版本可以使用完整地址。

```bash
export BISCUIT_UPDATE_MIRROR='https://gh-proxy.com/https://github.com/feiyuzeng2006/Biscuit/releases/download'
```

[gh-proxy.com](https://gh-proxy.com/) 是第三方下载代理，会看到请求的公开文件和来源 IP，可用性随网络和时间变化。此设置只影响安装包下载。更新元数据和 SHA256 仍须从 GitHub 获取。下载失败、文件长度或摘要不符时继续尝试下一来源，最后尝试 GitHub。只提供浏览器下载入口的安装方式仍打开官方地址。

2026-12-17 在一次外网实测中，代理完整返回 [0.96.0 的官方附件](https://github.com/feiyuzeng2006/Biscuit/releases/tag/desktop-v0.96.0)，包括 AppImage、deb、Windows 安装器和 SHA256SUMS，四份 SHA256 与 GitHub 发布元数据一致。该测试仅覆盖本次请求。

## 自行同步镜像

GitHub Releases 发布完成后，维护者可以把同一批安装包同步到公开 HTTPS 镜像。客户端使用 GitHub Releases 的 SHA256 校验安装包，发布桌面更新时需要确认 GitHub REST API 已返回附件的 `digest`，并保留 Linux 安装器读取的 `SHA256SUMS`。

1. 下载同一个 `desktop-vX.Y.Z` 标签的 `.AppImage`、`.deb`、`.exe` 和 `SHA256SUMS`。在下载目录执行 `sha256sum -c SHA256SUMS`。
2. 在 CNB 的公开仓库用同一个标签创建 Release，原样上传附件。用流水线同步时，可用 `git:release` 创建 Release，再用 `cnbcool/attachments` 上传。 [CNB 发布文档](https://docs.cnb.cool/zh/build/internal-steps/git/release.html)
3. 从无需登录的网络下载镜像上的三个安装包，再用第 1 步的官方 `SHA256SUMS` 核对。确认访问和校验通过后，在当期发布说明中公布镜像基址。

CNB 下载地址形式为 `https://cnb.cool/<组织>/<仓库>/-/releases/download/desktop-vX.Y.Z/<文件名>`。其他镜像同样需要支持 `<基址>/<标签>/<官方文件名>`，并允许匿名下载完整文件。

发布说明可以使用这一段，将示例中的组织和仓库替换为实测可访问的值。

> 国内下载可设置 `BISCUIT_UPDATE_MIRROR=https://cnb.cool/<组织>/<仓库>/-/releases/download`。安装器会逐个尝试配置的 HTTPS 镜像，随后回退 GitHub，并校验官方 SHA256。Windows x64 的 `Biscuit.Setup.X.Y.Z.exe` 内置 Python 和 Git Bash，下载并校验后可离线安装。

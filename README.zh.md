# Biscuit

简体中文 | [English](README.md)

打开项目，查找函数，沿导入关系找到受影响的代码和测试。把选中的几行交给 Biscuit，在写入前审阅修改，完成后核对校验结果。

Biscuit 原名 Feiyu，命令和现有数据目录保持不变。

**源码预览**　项目地图、选行引用、任务记录和订阅连接在当前源码及用它构建的预览包内。公开发布的 0.96.0 仍使用上一版界面。[工作台使用说明和验证方法](docs/studio.md)

**团队交付验收**　在 Linux 桌面打开 Git 项目，按 `Ctrl Shift Y`。确认要求后，用同一组示例或封存测试对照旧版与候选版，导出客户可离线查看的报告。当前源码为未计费预览。[试用、复验与运行条件](docs/delivery.md)

按 `Ctrl P` 搜索文件、符号或关键词，也可以直接粘贴一段报错。输入 `Feiyu.use_model` 跳到类方法，或输入 `feiyu/agent.py:100` 打开指定行。在报错位置按 `Shift Enter`，只引用那一行。思考强度可在任务输入框中调整，实际可选档位取决于模型。

## Linux 安装

**推荐：一条命令，装好桌面版和终端版。** 适用于 Linux x86_64，需要能联网。

```bash
curl -fsSL https://raw.githubusercontent.com/feiyuzeng2006/Biscuit/main/get.sh | bash
```

不需要预装 Python 或 Node.js，也不需要 sudo。程序安装在用户目录；脚本会在需要时把命令目录加入 Bash 或 Zsh 配置。

安装完成后，从应用菜单打开 **Biscuit**（旧发行版显示 **Feiyu**）。也可以新开一个终端运行：

```bash
feiyu-desktop  # 桌面版
feiyu          # 终端版
```

升级时，重新运行上面的安装命令即可。

### 手动下载安装包

到 [下载页面](https://github.com/feiyuzeng2006/Biscuit/releases/latest) 选择一种格式：

- **deb**：适用于使用 apt 的发行版。下载后在文件所在目录运行 `sudo apt install ./feiyu-desktop_0.96.0_amd64.deb`。
- **AppImage**：下载后运行 `chmod +x Biscuit-0.96.0.AppImage`，再双击打开。若提示缺少 FUSE，建议使用上方一键安装方式。

安装包未签名。各版本的系统验证范围和已知限制见下载页面。

### 国内镜像下载

预览版在支持应用内更新的安装方式下可勾选「免费镜像 gh-proxy.com」。本仓库的安装脚本也支持 `BISCUIT_UPDATE_MIRROR=gh-proxy bash get.sh`。此选项默认关闭，第三方仅提供安装包，校验值来自 GitHub。

在运行一键安装脚本或从终端启动 Biscuit 前，将 `BISCUIT_UPDATE_MIRROR` 设为一个或多个 HTTPS 下载基址，用逗号或空格分隔。CNB 镜像的基址格式为 `https://cnb.cool/<组织>/<仓库>/-/releases/download`。下载会按顺序尝试镜像，失败后回退到 GitHub Releases。

Windows 用户可在 PowerShell 设置 `$env:BISCUIT_UPDATE_MIRROR = '<HTTPS 下载基址>'`，再从同一窗口启动已安装的 `feiyu-desktop.exe`。

每份安装包都用 GitHub 官方 SHA256 校验。如果连不上 GitHub 的校验信息，可在另一台设备获取安装包和官方校验值后拷贝过来。Linux 离线安装命令为 `bash get.sh Biscuit-0.96.0.AppImage <官方SHA256>`。维护者可按[镜像发布流程](docs/release-mirrors.md)同步。

## 更新提示

桌面端在启动时和运行期间每六小时检查一次，也可以手动检查或稍后处理。

从 0.93.0 起，侧栏发现新版后点「立即更新」，下载和校验完成后点「重启并更新」。AppImage 会在原路径替换，原快捷方式仍然有效。deb 安装可能需要系统授权。0.92.0 及更早版本需要先按原安装方式升级一次。

## 首次启动

桌面预览版可先浏览本地项目。需要模型时，打开「模型与订阅」，选择 ChatGPT 登录、编程套餐密钥或「添加 API 模型」。部分订阅通过本机安装的官方终端客户端使用，登录、权限和用量由相应客户端管理。

终端版运行 `feiyu`，用 `/connect` 管理订阅，用 `/key add` 配置独立 API。旧版桌面仍可点「连接模型」添加 API。请核对套餐地区、密钥和计费设置。

## 从源码安装终端版

需要 Git、Python 3.10+ 和网络连接。在 Linux 终端执行：

```bash
git clone https://github.com/feiyuzeng2006/Biscuit.git
cd Biscuit
./install.sh --cli-only
~/.local/bin/feiyu
```

若提示缺少 venv，Debian/Ubuntu 可先运行 `sudo apt install python3-venv`。请保留源码目录；更新代码后重新运行安装脚本即可。

## Windows

到[下载页面](https://github.com/feiyuzeng2006/Biscuit/releases/latest)下载 **Biscuit.Setup.0.96.0.exe**，适用于 Windows 10 及更新版本的 x64 系统。双击即可离线安装，包内已包含 Python 和 Git Bash。升级会保留原有 Feiyu 配置和对话，连接在线模型仍需联网。

安装包尚未签名，Windows 可能显示安全提示。安装前可在 PowerShell 运行 `Get-FileHash .\Biscuit.Setup.0.96.0.exe -Algorithm SHA256`，与官方发布页的 `SHA256SUMS` 核对。

暂未提供 macOS 安装包。

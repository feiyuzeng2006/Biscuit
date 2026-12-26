# Biscuit 工作台

这是当前源码和本地预览包的使用说明。公开下载页仍对应上一次发布的桌面版。新工作台沿用现有的配置目录。试用时请用自己信任的项目，暂不连接账户也可以查代码。

## 从一段代码开始

例如，日程页面漏算了首场活动。打开项目，按 `Ctrl P`，搜索负责合计时长的函数。光标停在结果上时可以用方向键切换候选。

| 希望做什么 | 操作 |
| --- | --- |
| 查看定义 | 输入函数、类方法或 `路径:行号`，按回车 |
| 追踪影响范围 | 在项目首页搜索，按 `Ctrl Enter` 将候选文件置于地图中央。左侧列出引用它的文件，右侧列出它导入的文件 |
| 查看其他位置 | 点击图中分组的标题，筛选引用、依赖、符号定义和相关测试 |
| 引用整个文件 | 选中搜索结果，按 `Shift Enter`。也可以点击地图下的「引用文件」 |
| 只引用几行 | 在右侧文件预览中划选代码，点击底部的引用按钮。例如 `@src/duration.js:3-4` 或 `@"src/meeting time.js":3-4` |
| 根据报错找代码 | 按 `Ctrl P` 后直接粘贴堆栈。回车打开项目内的报错位置，`Shift Enter` 只引用选中报错行 |

引用在发送时从磁盘读取。一个范围最多 400 行，源文件最多 2 MiB，一次消息中的引用共用 20,000 字符预算。读取失败、越界或超限时先检查随消息附上的提示。行号跟随保存后的文件，选行不会给文件授予整篇已读状态。模型之后仍可按工作区权限请求更多内容。

### 从一段报错定位

如果项目里有 `src/duration.js`，把下面的内容直接粘到查找框。

```text
TypeError: Cannot read properties of undefined
    at total (src/duration.js:4:9)
    at run (tests/duration.test.mjs:12:3)
```

匹配到的文件按报错顺序排列。Python 先看最内层调用，JavaScript 优先看栈顶。标为「报错位置」的行号来自粘贴的文本，其余为检索候选。复制自不同版本的日志可能与现有源码错行。粘贴超过 8,192 字符时保留开头和末尾。查找在本地完成，输入框不把原始日志自动加入对话。

### 让结果可以复查

1. 在设置中填入项目真正的校验命令。例如日程项目的 `node tests/duration.test.mjs`。确认工作区可信，先读清命令会做什么。
2. 发送「修正总时长漏掉第一项的问题，保留空列表为零的行为」。按当前权限模式核对写入建议和执行请求。未同意的操作不会因为打开预览而执行。
3. 打开「任务记录」。在「写入文件」核对短文本差异，在「校验」对照修改前、修改后的结果和退出码，在「操作」检查失败、取消及待核对的步骤。点击文件名打开的是磁盘上的当前版本。
4. 会话恢复、文件变化或日志缺失会影响旧结果的可信度。刷新记录会重新核对快照和日志。点「重新运行校验」并确认命令，才会执行当前已经设置的命令。无需再次调用模型。

记录以当前任务为单位。文件工具的短文本差异只在当前进程内保留最近 40 次，单次最多呈现 60 行、约 8 千字符。终端命令产生的改动、过大的文本和旧会话可能没有差异片段。要交付补丁，仍需检查项目本身的版本控制记录。快照不能证明被忽略的文件、网络服务、工具版本和所有环境变量都保持不变。

### 交付前再核对一次

打开「任务记录 → 校验 → 交付验收」，或按 `Ctrl Shift Y`。可主动带入本轮要求，也能对其他助手写入 Git 工作区的代码独立验收。在旧版和候选版上运行相同的函数示例或封存测试，给客户导出离线报告，给同事导出可复验的标准。详见[交付验收与三个示例](delivery.md)。

## 选择账户与计费方式

桌面端入口是侧栏「模型与订阅」。终端使用 `/connect` 管理订阅，`/model` 切换配置，`/key add` 添加独立 API。服务商可能调整可用模型、地区和计费条件，优先核对对应账户的控制台。

### 在 Biscuit 里使用 ChatGPT

选择 ChatGPT，在系统浏览器确认授权，返回工作台后选择该账户列出的模型。Biscuit 使用 OpenAI 面向开源应用的登录流程、回环地址、PKCE 和带签名的身份令牌。模型通过 Responses 接口流式响应，工具归在 `biscuit` 命名空间，设置 `store=false`。推理与工具结果仍要发送给所选服务。遇到需启用套餐或重新授权的提示时，回到对应账户操作。可以取消等待，或在账户旁退出。

[登录流程](https://developers.openai.com/siwc/token-sharing-open-source/sign-in) · [账户和会话](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions) · [模型和推理](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference) · [预览限制](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations) · [管理用量](https://chatgpt.com/settings/usage)

### 在 Biscuit 里使用编程套餐

选择「编程套餐」，先选服务和地区，再填写套餐专用的密钥和该套餐可用的模型 ID。点「保存并使用」只保存配置，实际推理仍需服务端接受该组合。建议的模型 ID 可以编辑。各项使用固定的服务商地址。

| 服务 | 可选地区及要点 |
| --- | --- |
| [Kimi Code](https://www.kimi.com/en/help/kimi-code/models) | 中国内地、国际。按开通账户选用对应的 Coding 地址 |
| [MiniMax M Plan](https://platform.minimax.io/subscribe/coding-plan) | 中国内地、国际。使用对应区域的套餐密钥，核对[兼容接口](https://platform.minimax.io/docs/api-reference/text-openai-api) |
| [阿里云百炼 Coding Plan](https://help.aliyun.com/zh/model-studio/coding-plan) | 中国内地。使用 `sk-sp-` 开头的套餐密钥 |
| [火山方舟 Coding Plan](https://docs.volcengine.com/docs/ark/coding-plan-personal-ai-other-tools?lang=zh) | 中国内地。使用已开通该套餐的账户。选择 `ark-code-latest` 时在方舟控制台管理模型 |
| [小米 MiMo Token Plan](https://mimo.mi.com/docs/zh-CN/tokenplan) | 中国内地、新加坡、欧洲。按[集群](https://mimo.mi.com/docs/tokenplan/integration)选择，填写 `tp-` 或 `ttp-` 开头的密钥 |
| [OpenCode Go](https://opencode.ai/docs/console/go/) | 国际。可按需读取支持工具的[公开模型目录](https://opencode.ai/docs/console/harnesses/)。若工作区开启 Use balance，超额后可能扣除余额 |

Biscuit 不会因套餐请求失败而自动改用另一把 API 密钥。删除当前订阅配置前先切换模型或新建会话。要停止远程账户授权，请同时退出对应登录或在服务商处撤销密钥。切换服务后，下次发言会将兼容的对话内容和工具记录交给新服务。涉及敏感项目时先开启新会话。

### 使用其他官方客户端

在「官方客户端」中打开已安装的 [Claude Code](https://code.claude.com/docs/en/quickstart)、[Antigravity CLI](https://antigravity.google/docs/install/?tab=cli)、[GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/authenticate-copilot-cli)、[Codex CLI](https://developers.openai.com/codex/cli/) 或 [Mistral Vibe](https://docs.mistral.ai/vibe/code/cli/)。工具在当前项目的独立终端中运行，沿用官方登录、计费、审批和会话。Biscuit 不提取这些程序的 OAuth 凭据。请单独检查它们的执行权限，尤其在打开陌生项目时。收起终端后进程仍能运行，需要结束时使用停止按钮。

如果启动 Biscuit 的环境中设置了这个客户端的已知登录或 API 变量，例如 [Claude Code 的 `ANTHROPIC_API_KEY`](https://code.claude.com/docs/en/authentication) 或 [Copilot 的令牌变量](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/authenticate-copilot-cli)，启动新终端前可以选择。

- 「使用本机配置」从该子进程移除[已识别的登录与端点变量](../desktop/electron/clients.mjs)，优先让客户端使用自己的本机配置。
- 「沿用环境变量」允许这个客户端读取对应的已知变量。选择仅用于这次启动。其他客户端的已识别凭据仍被移除。

这只涉及列出的环境变量。未列出的变量、客户端本身的配置文件、凭据管理器和代理配置仍可能生效。请在客户端内核对实际账户及计费方式。

本机配置默认位于 `~/.config/feiyu`，设置 `XDG_CONFIG_HOME` 时使用该目录下的 `feiyu`。其中的 `models.json` 和 `chatgpt/accounts.json` 含敏感凭据，按用户私有文件保存，内容未加密。请勿上传、截图分享或放入工作区。

## 本地检索的范围

桌面端和模型的只读工具 `code_map` 共用检索实现。项目地图提供下一步阅读位置，实际编辑仍需遵守文件读取和写入规则。

- 首次访问读取支持的源码，后续查询重新枚举路径，按文件标识、大小和时间戳复用未改动的记录。索引保留符号、词频、路径和静态导入关系。浏览地图本身不调用模型。
- Python 用 AST。桌面版使用 Tree-sitter 解析 JavaScript、TypeScript、TSX、Rust、Java、Go、C 和 C++。轻量安装没有相应语法包时使用保守的文本提取。部分语言仅提取定义。动态加载、路径别名和跨包引用可能无法解析。
- 项目地图和短查询考虑文件路径、符号命中、BM25 词频、中文二元词组和词形，在导入图上做 8 步个性化 PageRank。长描述按标题、标识符和正文分别加权。相关测试最多沿反向依赖追踪两跳，是否覆盖变更要以运行和断言为准。
- 不在主目录或文件系统根目录建立地图。过滤隐藏内容、敏感路径、被读取或搜索规则禁止的条目等。单个源文件最多 320 KiB，索引保留最多 2,400 个文件，另有词项上限、16 MiB 源码和约 6 秒的扫描预算。达到上限时会显示「部分索引」。可以打开较小的子项目。
- 指定文件时，将清单中匹配的路径优先纳入索引。找不到指定路径和行号时不会改开相似文件。未找到精确符号时，可在剩余的字节和时间预算内继续检查最多 2,400 个候选，找到定义后替换索引尾项。所有候选仍受相同的读取规则约束。
- 右侧预览使用独立工作线程解析高亮，长文件和超时会退回纯文本。选行按源文件行号计算。

## 复验

在独立 Python 环境安装源码和可选依赖。若机器配置了 HTTP 代理，请将回环地址加入 `NO_PROXY`。

```sh
python -m pip install -e '.[openai,navigation]' pytest
python -m pytest -q tests/test_codemap.py tests/test_mentions.py tests/test_activity.py tests/test_subscriptions.py tests/test_history_switch.py
python dev/codemap-benchmark.py
python dev/codemap-benchmark.py --package pydantic
python dev/codemap-benchmark.py --package prompt_toolkit
python dev/codemap-benchmark.py --package asyncio
```

第一组是 [24 条开发查询](../dev/codemap-cases.json)。另外三组各从当前安装版本中按 SHA-256 排序抽取最多 80 个名称唯一的公开定义，独立比对文件和行号。BM25 基线使用相同源码。结果会随工作区、依赖版本和机器负载变动。该评测仅覆盖检索，无法用来推断整个编程智能体的相对能力。

在已安装 Node.js、Python 及本机编译工具的环境中构建桌面端。以下为 Linux 的无显示器测试方式，在图形会话中可以去掉 `BISCUIT_HEADLESS=1`。

```sh
cd desktop
npm ci
npm run payload
npm run build
npm test
BISCUIT_HEADLESS=1 npm run test:desktop
BISCUIT_HEADLESS=1 npm run test:a11y
npm run gallery
```

打开 `desktop/test-results/Biscuit-工作台预览.html`，用左右方向键翻页，单击图片切换原始大小。预览内嵌浅色和深色截图，无需网络。截图来自临时项目和隔离账户。端到端测试由本地回环服务生成确定的工具请求，Biscuit 实际检索、读写、执行测试、核对任务记录。授权使用受控回调与模拟服务，官方客户端终端使用测试程序。

`test:a11y` 用开发依赖 axe-core 检查首次启动和工作台的浅色、深色界面。结果写入 `desktop/test-results/accessibility.json`。其中 `violations` 是自动检查发现的问题，`manual` 是仍需人工复核的规则。对比度取样时要排除遮挡文字的滚动条。用方向键将报错列表滚到首尾，确认焦点所在行仍可见，再核对引用的行号。自动检查无法代替读屏器实测。

真实仓库的试验设计、成绩与局限见[问题定位评测](issue-navigation.md)。第三方镜像的选择与完整性校验见[下载镜像](release-mirrors.md)。

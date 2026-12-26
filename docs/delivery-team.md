# 交付验收的离线团队授权

供 Biscuit 的构建与发行负责人使用。试用步骤见[交付验收](delivery.md)。

默认源码运行与 `npm run payload` 生成的后端均为本地预览，界面显示「团队预览 · 未计费」。这个包只用于试用。需要限制新建和执行时，请在构建阶段指定团队公钥。签发与收费是两个独立流程，目前没有支付接口、自动续费、价格配置或用户追踪。

## 构建团队版

在独立的签发环境中保管一对 Ed25519 密钥。构建机只拿到 PEM 格式的公钥。签发工具接受加密 PKCS#8 私钥并在终端交互读取口令。请将私钥留在签发环境，不要放进项目目录、安装包或命令参数。

在 `desktop` 目录安装开发依赖后执行下列命令，公钥路径换为实际文件。

```bash
npm run payload -- --delivery-public-key /path/to/team-public.pem
npm run dist:linux -- --config.directories.output=release/team
```

构建脚本校验公钥类型，将原始公钥的十六进制值编入 PyInstaller 启动钩子。Linux 上会打开隔离的临时配置目录，通过实际桌面服务验证未激活状态。生成的普通预览与授权构建都使用 `desktop/build/backend`，后一次成功构建会替换该目录。请分别打包并核对日志中的 `Delivery license: required` 或 `Delivery license: local preview, no billing`。构建失败时不要沿用旧输出发布。

## 离线签发

在装有 Python 和 cryptography 的签发环境里运行 `desktop/scripts/delivery_owner.py`。下例使用虚构的团队编号和示例日期。团队名会在激活前显示，建议使用无个人信息的短编号。私钥文件应只允许所有者读取。已存在的输出文件不会被覆盖。

```bash
python3 delivery_owner.py issue \
  --key /private/path/signing-key.pem \
  --team pilot-001 \
  --start 2027-01-01 --through 2027-01-31 \
  --out pilot-001.license
```

起止日按 UTC 计算，包含最后一天。上例在 2 月 1 日 00:00 UTC 到期。授权载荷固定为功能标识 `biscuit.delivery.v1`、团队编号、起始和结束 Unix 秒数。服务端对字段排序，按紧凑 UTF-8 JSON 验证签名。不会将用户账户、API 密钥或项目数据写入授权。

在桌面打开项目，按 `Ctrl Shift Y`，选择授权文件。应用先在本机检查签名和时间，显示团队标识及有效期。只有用户确认后才写入 `$XDG_CONFIG_HOME/feiyu/delivery.license`，默认在 `~/.config/feiyu/`。更换授权会提示替换，签名错误、文件变更、尚未生效或已经到期时无法激活。

到期后原有记录可查看，报告和标准可导出。无法新建、修订、执行或补录人工结论。普通任务、代码导航和模型接入不依赖这一授权。此模式依靠本机时钟和已分发的公钥，无法在线撤销、统计设备数、限制同一授权文件的复制或阻止修改源码。团队收费与续用仍需人工管理。

## 用一次性样本验收

下面的测试不需要真实客户或生产密钥。在 Linux 桌面开发目录中运行。先构建普通预览，准备本机的打包 Python。测试脚本只写出随机测试公钥和三个短期样本，匹配的签名私钥不会落盘。不要发布测试构建。

```bash
npm run payload
work=$(mktemp -d)
build/python-build/bin/python tests/delivery_team_fixture.py "$work/fixtures"
npm run payload -- --delivery-public-key "$work/fixtures/test-public.pem"
npm run build
BISCUIT_HEADLESS=1 BISCUIT_DELIVERY_TEST_LICENSES="$work/fixtures" npm run test:delivery
npm run payload
```

测试在临时 HOME 和 Git 项目上检查未激活、取消、激活、篡改、续期、到期后重新打开和导出、复验限制。最后一条命令恢复未计费预览后端。部署团队版时应另用正式公钥重新构建。

// Offline walkthrough made only from the Electron acceptance screenshots.
// Run after test:desktop. No account data, current project path or remote assets.
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('..', import.meta.url));
const results = path.join(root, 'test-results');
const delivery = process.argv.includes('--delivery');
const source = await readFile(new URL('./gallery.html', import.meta.url), 'utf8');
const png = async file => {
  const bytes = await readFile(file);
  if (bytes.toString('ascii', 1, 4) !== 'PNG') throw Error('Expected PNG ' + file);
  return { width:bytes.readUInt32BE(16), height:bytes.readUInt32BE(20),
    image:'data:image/png;base64,' + bytes.toString('base64') };
};
const screens = [
  ['项目', 'home', '项目地图', '以 agent.py 为中心，左侧是引用它的文件，右侧是它的依赖。选择分支上的文件，就能继续追踪。'],
  ['项目', 'first-use', '初次打开', '先选择项目文件夹。浏览代码无需登录，连接模型后再发送任务。'],
  ['项目', 'empty', '空项目', '尚未发现源码时，可以浏览当前目录或选择已有项目。'],
  ['代码', 'code-search', '查找代码', '按 Ctrl P 搜索文件、函数或关键词。回车打开，Shift 加回车引用文件。'],
  ['代码', 'diagnostic', '粘贴报错', '把堆栈贴进查找框，直接定位项目内的报错行。按 Shift 加回车只引用该行，日志留在本地。'],
  ['代码', 'definition', '跳到定义', '在右侧预览目标行。选中代码后点击下方的引用按钮，只把指定行加入任务。'],
  ['代码', 'relations', '查看文件关系', '在文件的定义、引用、依赖和相关测试之间切换。'],
  ['任务', 'approval', '写入前审批', '日程时长少算了第一项。审批前文件保持原样，可以先看建议修改的那一行。'],
  ['任务', 'task-with-file', '核对修复', '本地模型测试服务给出修改建议，Biscuit 实际写入文件并运行 Node 测试。右侧是写入后的内容。'],
  ['任务', 'changes', '查看写入记录', '任务记录保留文件工具写入时的短文本对比。点击文件名，可查看磁盘上的当前版本。'],
  ['任务', 'checks', '核对校验', '对照修改前后的执行结果。手动重跑需要确认命令，无需再次请求模型。'],
  ['连接', 'subscriptions', 'ChatGPT 账户', '使用系统浏览器登录。可选模型与用量取决于授权账户。此画面未登录真实账户。'],
  ['连接', 'plans', '编程套餐', '选择服务与地区，核对专用端点和模型 ID。保存配置不会主动发起付费测试。'],
  ['连接', 'clients', '官方客户端', '通过独立终端打开已安装的官方工具。此处使用隔离测试环境，客户端自行管理登录和执行权限。'],
];
const reviews = [
  ['标准', 'welcome', '交付验收', '在 Git 项目中按 Ctrl Shift Y。以下画面来自本机 Electron 实测，使用示例项目和模拟人工确认。'],
  ['标准', 'compose', '录入客户要求', '按行拆分要求。明确的数字样例会给出建议，无法判断的要求留给人工核对。'],
  ['标准', 'edit', '逐条检查', '根据导入关系选取测试，也可以补查单元素列表等边界输入。预期由用户确认。'],
  ['标准', 'confirm', '封存标准', '核对旧版提交、要求、测试摘要和检查范围。后续修订会保留上一版。'],
  ['对照', 'approval', '运行前确认', '只在明确确认后启动隔离进程。每个版本各运行两轮，工作区保持原样。'],
  ['对照', 'pending', '待核对', '两场时长从 60 修复为 90，空列表仍返回 0。跨时区行为尚未确认。'],
  ['对照', 'passed', '核对结果', '人工确认由界面测试模拟。可指定旧版必须失败的目标用例，展开自动项查阅两轮执行记录。'],
  ['对照', 'weakened', '测试被改动', '把预期改为 60 后，项目测试全绿。Biscuit 仍对照封存的 90 分钟，发现修复没有生效。'],
  ['对照', 'revision', '复查测试变更', '断言数量相同，内容却发生变化。标准修订前需要说明原因。'],
  ['交付', 'preview', '客户报告', '选择哪些内容随报告交付。保存前再次核对，收件人无需安装应用。'],
  ['交付', 'share', '同事复验', '同事导入 JSON，在自己的仓库确认后复验。双方可以核对报告中的标准文件摘要。'],
  ['交付', 'history', '历史记录', '每次运行独立留存。打开记录时再次核对标准、文件和运行环境。'],
];
const scenes = [];
for (const [group, key, title, note] of delivery ? reviews : screens) {
  const variants = [];
  for (const width of key === 'home' || key === 'welcome' ? [1440, 1100, 800] : [null]) {
    const pair = {};
    for (const theme of ['light', 'dark']) {
      const name = width ? theme + '-' + width : (theme === 'dark' ? 'dark-' : '') + key;
      const entry = (theme === 'dark' ? 'dark-' : '') + key + (width ? '-' + width : '');
      pair[theme] = await png(delivery ? path.join(results,'delivery',entry+'.png') :
        path.join(results, 'biscuit-' + name + '.png'));
    }
    if (pair.light.width !== pair.dark.width || pair.light.height !== pair.dark.height) {
      throw Error('Mismatched theme sizes for ' + key);
    }
    variants.push(pair);
  }
  scenes.push({ group, key, title, note, variants });
}

const icon = await png(path.join(root, 'icons/256.png'));
const title = delivery ? '交付验收预览' : '工作台预览';
const output = path.join(results, 'Biscuit-' + title + '.html');
await writeFile(output, source.replaceAll('工作台预览',title).replaceAll('##LOGO##', icon.image)
  .replace('##DATA##', JSON.stringify(scenes).replaceAll('<', '\\u003c')));
console.log('Wrote ' + scenes.length + ' scenes to ' + output);

"""Build three reproducible, local demo workspaces and run the actual acceptance service.

Run from the repository root with PYTHONPATH=. and a *new* output directory.
The command creates its own Git projects. It never runs an existing checkout.
"""

import argparse
import json
import os
import subprocess
import tempfile
import zipfile
from pathlib import Path

ORIGINAL = """// Each entry is the duration of one event, in minutes.
export function totalMinutes(slots) {
  return slots.slice(1).reduce((sum, minutes) => sum + minutes, 0);
}
"""
FIX = ORIGINAL.replace('slots.slice(1)', 'slots')
INCORRECT = ORIGINAL.replace('slots.slice(1)', 'slots.slice(-1)')
HARDCODED = """// Handles the two examples in the project test, but not an arbitrary schedule.
export function totalMinutes(slots) {
  return slots.length ? 90 : 0;
}
"""
SUITE = """import test from 'node:test';
import { strictEqual } from 'node:assert/strict';
import { totalMinutes } from './duration.mjs';

test('two events', () => strictEqual(totalMinutes([30, 60]), 90));
test('empty schedule', () => strictEqual(totalMinutes([]), 0));
"""
EXAMPLES = [
    {
        'kind': 'example',
        'goal': goal,
        'path': 'duration.mjs',
        'symbol': 'totalMinutes',
        'args': args,
        'expected': expected,
        'title': title,
    }
    for title, goal, args, expected in (
        ('两场活动分别为 30 和 60 分钟，合计 90 分钟', 'fix', '[[30,60]]', '90'),
        ('空日程的合计仍为 0 分钟', 'keep', '[[]]', '0'),
        ('只有一场活动时，保留完整的 45 分钟', 'fix', '[[45]]', '45'),
    )
]
CHECK = {
    'kind': 'suite',
    'goal': 'fix',
    'path': 'duration.test.mjs',
    'title': '同一份项目测试',
    'selector': 'two events',
}
README = """# Biscuit · 交付验收练习

这是本地生成的日程项目。Git 初始提交漏加了第一场活动。三个目录中各有一个修复候选版，项目自带的两个测试在三份候选版中都能通过。没有配置远程仓库。

## 动手试一次

1. 启动 Biscuit 交付验收预览版，选择本目录中的「01-正确修复」项目文件夹。不要在外层目录运行。
2. 打开左侧「交付验收」，或按 Ctrl Shift Y。点击「新建验收 → 导入标准 → 选择文件」，选择上一级的「日程验收标准.json」。
3. 点击「检查导入内容」，逐项核对，依次选择「核对标准」「确认并保存」「运行前核对」「确认并运行」。预期为 3 项全部符合标准。全程不需要模型和 API 密钥。
4. 切换到「02-错误补丁」，导入同一份标准。检查测试变更说明，留意测试将预期从 90 改成了 60。填写真实的核对意见，再确认和运行。预期只有 2 项符合标准，第一项仍返回 60。
5. 切换到「03-写死答案」，导入同一份标准。这次项目测试一行也没变。检查只含一场 45 分钟活动的日程，错误实现会返回 90。
6. 选择「预览报告」，勾选可对外分享的内容再导出。请把导出的文件放在项目目录之外，避免新增文件改变候选版。
7. 把「01-正确修复」的 duration.mjs 复制到「03-写死答案」内，刷新旧记录，再重新验收。原记录会标为过期，新记录会显示上次失败、这次通过的单项。若想再次练习，可解压一份新副本。

## 额外练习

三份附带的 HTML 报告使用「完整标准-含封存测试.json」。生成器在写入候选改动前先确认了三项函数要求和一份项目测试，指定 two events 为旧版必须失败的目标用例。错误补丁改动了测试，但复验仍用封存的原测试。三份报告分别有 4、2、3 项符合标准，只有第一份通过。可以逐份对照标准文件的 SHA-256 摘要。

可以在「01-正确修复」和「03-写死答案」中导入完整标准直接验证。若在「02-错误补丁」导入完整标准，因测试摘要不一致会阻止确认。请先恢复原测试，或用三项的标准独立检查。

- 三个项目中均有隐藏的 .git 目录。使用压缩包时请完整解压，文件管理器可能默认隐藏该目录。
- 生成的项目不需要 npm install。建议使用 Linux 系统 Node.js 22 或以上版本。Biscuit 还需系统 Git、bubblewrap 和 prlimit，以及可创建用户命名空间的环境。
- 浏览器直接打开报告即可离线查阅。示例不代表实际客户订单，也不会发生扣款。
"""


def command(repo, *args):
    env = {
        'PATH': '/usr/bin:/bin',
        'HOME': '/nonexistent',
        'LANG': 'C.UTF-8',
        'GIT_CONFIG_GLOBAL': '/dev/null',
        'GIT_CONFIG_NOSYSTEM': '1',
        'GIT_AUTHOR_DATE': '2026-12-17T12:00:00+00:00',
        'GIT_COMMITTER_DATE': '2026-12-17T12:00:00+00:00',
    }
    return subprocess.run(args, cwd=repo, env=env, capture_output=True, check=True, timeout=15).stdout


def initialize(repo):
    repo.mkdir()
    command(repo, '/usr/bin/git', 'init', '-q', '--template=', '-b', 'main')
    (repo / 'duration.mjs').write_text(ORIGINAL, encoding='utf8')
    (repo / 'duration.test.mjs').write_text(SUITE, encoding='utf8')
    command(repo, '/usr/bin/git', 'add', 'duration.mjs', 'duration.test.mjs')
    command(
        repo,
        '/usr/bin/git',
        '-c',
        'user.name=Biscuit demo',
        '-c',
        'user.email=demo@example.invalid',
        'commit',
        '-qm',
        'Original duration calculation',
    )


def review(repo, candidate, expected, expected_standard=None):
    from feiyu.delivery.service import Delivery

    service = Delivery(repo)

    def request(action, **fields):
        return service.dispatch({'action': action, **fields})

    # Agree on the same files *before* changing either the function or the tests.
    draft = expected_standard or {
        'title': '日程时长计算 · 示例',
        'base': 'HEAD',
        'criteria': EXAMPLES + [CHECK],
    }
    preview = request('review', draft=draft)
    saved = request('confirm', token=preview['token'], approved=True)
    plan = saved['plan']
    (repo / 'duration.mjs').write_text(candidate, encoding='utf8')
    if candidate == INCORRECT:
        (repo / 'duration.test.mjs').write_text(SUITE.replace(']), 90', ']), 60'), encoding='utf8')
    output = command(repo, '/usr/bin/node', '--test', 'duration.test.mjs')
    assert b'pass 2' in output, output
    key = saved['entry']['id']
    pre = request('prepare', id=key, version=plan['sha'])
    result = request('run', token=pre['token'], approved=True)
    run = result['run']
    assert result['verdict'] == ('passed' if candidate == FIX else 'failed'), result['verdict']
    assert [r['state'] for r in run['rows']] == expected
    assert run['drift'] is (candidate == INCORRECT)
    print(repo.name, 'node:test 2/2', result['verdict'], expected)
    restored = Delivery(repo).dispatch({'action': 'open', 'id': key})
    assert restored['verdict'] == result['verdict']
    report = request(
        'report',
        id=key,
        run=run['id'],
        evidence=run['sha'],
        options={'titles': True, 'examples': True, 'targets': True},
    )
    assert report['redactions'] == 0
    standard = request('standard', id=key, version=plan['sha'])
    assert standard['sha'] in report['html']
    return json.loads(standard['json']), report['html']


def build(out):
    out.mkdir(parents=True, exist_ok=False)
    good, bad, constant = out / '01-正确修复', out / '02-错误补丁', out / '03-写死答案'
    for repo in (good, bad, constant):
        initialize(repo)
    full, passed = review(good, FIX, ['fixed', 'kept', 'fixed', 'fixed'])
    other, rejected = review(bad, INCORRECT, ['missed', 'kept', 'fixed', 'missed'], full)
    third, edge = review(constant, HARDCODED, ['fixed', 'kept', 'missed', 'fixed'], full)
    assert full == other == third
    simple = dict(full, original=full['original'][:3], criteria=full['criteria'][:3])
    for file, data in [('日程验收标准', simple), ('完整标准-含封存测试', full)]:
        (out / (file + '.json')).write_text(
            json.dumps(data, ensure_ascii=False, indent=2) + '\n', encoding='utf8'
        )
    for name, value in [
        ('01-修复通过.html', passed),
        ('02-仍未修复.html', rejected),
        ('03-写死答案.html', edge),
        ('开始使用.md', README),
    ]:
        (out / name).write_text(value, encoding='utf8')
    # Include hidden Git metadata, with no absolute name, hooks or remotes.
    with zipfile.ZipFile(out.parent / 'Biscuit-交付验收示例.zip', 'x', zipfile.ZIP_DEFLATED) as archive:
        for path in sorted(out.rglob('*')):
            if path.is_file():
                archive.write(path, path.relative_to(out.parent))


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('out', type=Path, help='New destination directory')
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as private:
        os.environ['XDG_STATE_HOME'] = str(Path(private) / 'state')
        os.environ['XDG_CONFIG_HOME'] = str(Path(private) / 'config')
        build(args.out.resolve())
        print('Verified three candidates, three real reports, and portable criteria in', args.out)

"""Repeat a finite matrix of checks in separate, read-only, offline processes."""

import json
import os
import re
import shutil
import sys
import tempfile
import time
from pathlib import Path

from .. import permissions
from . import probes
from .common import (
    Cancelled,
    ReviewError,
    check,
    encode,
    equivalent,
    fingerprint,
    label,
    parse_json,
)
from .criteria import overlay
from .process import OutputLimit, invoke
from .repository import is_test

REPEATS = 2
# Increment when the interpretation of captured observations changes. Old evidence
# remains readable but must not be considered current under new acceptance rules.
RULE_VERSION = 4
PER_CHECK = 6
TOTAL = 120
EXTENDED_CHECK = 90
EXTENDED_TOTAL = 540
LIMIT = 256 * 1024
CACHE_LIMIT = 128 * 1024 * 1024
BIN = {
    'git': '/usr/bin/git',
    'python': '/usr/bin/python3',
    'node': '/usr/bin/node',
    'bwrap': '/usr/bin/bwrap',
    'prlimit': '/usr/bin/prlimit',
}
ENV = {'PATH': '/usr/bin:/bin', 'HOME': '/nonexistent', 'LANG': 'C'}
PROBLEMS = {
    'dependency': '依赖或模块无法载入',
    'module': '找不到项目内的模块',
    'interface': '模块未提供所需接口',
    'metadata': 'Git 查询失败，隔离副本不含仓库历史',
    'history': 'Git 查询失败，请核对只读提交和所选历史路径',
    'machine': '未取得离线虚拟机的完整运行结果',
    'sandbox': '用例失败且尝试启动内层隔离',
    'resource': '隔离环境的文件或资源上限不足',
    'target': '未找到文件或函数',
    'format': '结果并非可比较的 JSON',
    'error': '运行异常，未取得目标断言',
    'empty': '没有实际运行的用例',
    'no_assert': '未观察到足够的标准断言',
    'skipped': '包含跳过或待办的用例',
    'incomplete': '未取得完整的测试结果',
    'timeout': '运行超时',
    'output': '结果超出长度限制',
    'exit': '进程异常退出',
    'unstable': '两轮结果不一致',
    'suite': '用例清单不同',
    'already': '旧版已通过，无法证明修复',
    'original': '旧版未通过，无法证明行为保持',
    'case': '找不到唯一的目标用例，请核对名称',
    'unrelated': '旧版失败的不是目标用例',
    'budget': '本轮验收已达到时间限制',
    'changed': '验收期间范围发生变化',
    'cancelled': '已停止',
    'capture': '无法复核运行后的工作区',
}
STATES = {
    'fixed': '已修复',
    'kept': '行为保持',
    'missed': '仍未修复',
    'regressed': '出现回归',
    'blocked': '证据不足',
    'pending': '待人工确认',
    'approved': '人工通过',
    'rejected': '人工未通过',
    'stopped': '已停止',
}
VERDICTS = {
    'partial': '有要求未覆盖',
    'passed': '验收通过',
    'failed': '未通过',
    'blocked': '证据不足',
    'pending': '待人工确认',
    'stale': '结论已过期',
    'stopped': '验收已停止',
}


def _bounds(folder, adapter, local=None):
    extended = local and local.extended
    options = local.options if local else {}
    args = [
        BIN['bwrap'],
        '--unshare-all',
        '--unshare-user',
        '--disable-userns',
        '--die-with-parent',
        '--new-session',
        '--cap-drop',
        'ALL',
        '--clearenv',
        '--setenv',
        'PATH',
        '/adapter/venv/bin:/usr/bin:/bin' if 'python' in options else '/usr/bin:/bin',
        '--setenv',
        'HOME',
        '/tmp',
        '--setenv',
        'LANG',
        'C.UTF-8',
        '--setenv',
        'TZ',
        'UTC',
        '--setenv',
        'GIT_TEMPLATE_DIR',
        '/adapter/templates',
    ]
    if 'node' in options:
        args += ['--symlink', '/adapter/packages/node_modules', '/node_modules']
    for path in ('/usr/bin', '/usr/lib', '/lib', '/lib64', '/usr/lib64'):
        if os.path.isdir(path):
            args += ['--ro-bind', path, path]
    args += [
        '--symlink',
        'usr/bin',
        '/bin',
        '--proc',
        '/proc',
        '--dev',
        '/dev',
        '--size',
        '33554432',
        '--tmpfs',
        '/tmp',
        '--size',
        '16777216',
        '--tmpfs',
        '/var/tmp',
        '--ro-bind',
        str(folder),
        '/job',
        '--chdir',
        '/job',
        '--ro-bind',
        str(adapter),
        '/adapter',
        '--remount-ro',
        '/',
        '--',
        BIN['prlimit'],
        '--cpu=60' if extended else '--cpu=5',
        '--nproc=64',
        '--fsize=134217728' if extended else '--fsize=4194304',
        '--as=2147483648',
        '--nofile=512' if extended else '--nofile=128',
        '--core=0',
        '--',
    ]
    return args


def _version(tool, interrupt):
    path = BIN[tool]
    check(os.path.isfile(path) and os.access(path, os.X_OK), f'缺少系统工具 {path}，请安装后重试。')
    st = os.stat(path)
    try:
        code, raw = invoke(
            [path, *(['-I', '-S'] if tool == 'python' else []), '--version'],
            interrupt=interrupt,
            timeout=3,
            limit=1024,
            env=ENV,
        )
    except (OSError, OutputLimit):
        raise ReviewError(f'无法读取系统工具 {path} 的版本。') from None
    version = raw.decode('ascii', 'ignore').strip()
    check(code == 0 and re.fullmatch(r'[\w.,+() /-]{1,100}', version), f'无法核对 {path} 的版本。')
    if tool == 'node':
        check(int(version.lstrip('v').split('.')[0]) >= 20, '请使用系统 Node.js 20 或更高版本。')
        version = 'Node.js ' + version
    return [version, st.st_ino, st.st_size, st.st_mtime_ns]


def _arguments(engine, local=None):
    if engine == 'python':
        binary = '/adapter/venv/bin/python3' if local and 'python' in local.options else BIN['python']
        return [binary, '-I', '-S', '-B', '/adapter/check.py']
    return [BIN['node'], '--max-old-space-size=160', '/adapter/check.cjs']


def _package_sources(local):
    if not (local and local.extended and 'python' in local.options):
        return []
    # Keep standalone modules and distribution metadata untouched. No bytecode
    # from the working tree or dependency directories is ever accepted.
    return sorted(
        name for name in local.packages.files
        if name.startswith('python/') and name.endswith('.py') and name.count('/') >= 2
        and all(part.isidentifier() for part in name[:-3].split('/'))
    )


def _compiler():
    return [BIN['python'], '-I', '-S', '-B', '/adapter/bytecode.py']


def environment(items, interrupt, local=None):
    check(sys.platform == 'linux', '隔离运行需要 Linux、bubblewrap 和 prlimit。')
    required = {'bwrap', 'prlimit'}
    if local and local.history:
        required.add('git')
    tools = sorted(required | {r['engine'] for r in items if r['kind'] != 'manual'})
    for tool in tools:
        path = BIN[tool]
        for command in (tool, path, os.path.basename(path)):
            check(permissions.verdict('bash', {'command': command}) != 'deny', '权限设置禁止启动验收工具。')
    commands = [_arguments(name, local) for name in tools if name in ('python', 'node')]
    if local and local.guest:
        from . import offline_vm

        commands.extend(offline_vm.launchers())
    packages = _package_sources(local)
    if packages:
        commands.insert(0, _compiler())
    wrapper = _bounds('source', 'adapter', local)
    checked = [wrapper, wrapper[wrapper.index(BIN['prlimit']) :], *commands]
    if local and 'python' in local.options:
        checked.append(_arguments('python'))
    for args in checked:
        for name in (args[0], os.path.basename(args[0])):
            check(
                permissions.verdict('bash', {'command': ' '.join([name, *args[1:]])}) != 'deny',
                '权限设置禁止启动此验收命令。',
            )
    for row in items:
        if row['kind'] != 'manual':
            name = os.path.basename(BIN[row['engine']])
            requested = [name + ' ' + row['path']]
            if row['kind'] == 'suite':
                requested.append(('node --test ' if name == 'node' else 'python -m unittest ') + row['path'])
            for cmd in requested:
                check(permissions.verdict('bash', {'command': cmd}) != 'deny', '权限设置禁止执行所选检查。')
    versions = {name: _version(name, interrupt) for name in tools}
    # Test namespace creation with system true. No project files or user commands
    # are mounted for this preflight. Never retry a failed sandbox on the host.
    try:
        with tempfile.TemporaryDirectory(prefix='biscuit-check-', dir='/tmp') as empty:
            cmd = _bounds(empty, empty, local) + ['/usr/bin/true']
            code, _ = invoke(cmd, interrupt=interrupt, timeout=3, limit=1024, env=ENV)
    except (OSError, OutputLimit):
        code = 1
    check(code == 0, '无法建立只读、断网的隔离环境。请检查 bubblewrap 和用户命名空间设置。')
    extended = local and local.extended
    seconds = EXTENDED_CHECK if extended else PER_CHECK
    budget = EXTENDED_TOTAL if extended else TOTAL
    if local and local.guest:
        # Prove that nested isolation is available without running the project.
        try:
            ready = local.guest.run(b'', None, None, 20, interrupt)
        except (OSError, OutputLimit, ValueError):
            ready = None
        check(ready == b'ready', '离线虚拟机预检未通过，请检查 KVM 和内层隔离。')
        selected = local.history.options['guest']
        checks = sum(r.get('path') in selected for r in items if r['kind'] == 'suite')
        budget += checks * REPEATS * 2 * local.guest.summary['seconds']
    inputs = local.summary() if local else None
    schema = [
        'delivery',
        RULE_VERSION,
        REPEATS,
        seconds,
        budget,
        inputs,
        wrapper,
        commands,
        probes.PYTHON,
        probes.NODE,
        probes.COUNT_JS,
        probes.BYTECODE if packages else None,
        len(packages),
    ]
    return {
        'versions': {k: v[0] for k, v in versions.items()},
        'repeats': REPEATS,
        'sha': fingerprint([versions, schema]),
        'seconds': seconds,
        'budget': budget,
        'local': inputs,
        'package_sources': len(packages),
        'commands': [' '.join(args) for args in commands],
    }


def _case_name(item, identity):
    if item.get('engine') != 'node':
        return identity
    # The identifier also carries nesting and source position. A user-specified
    # name must match exactly one case, even across describe blocks.
    data = json.loads(identity)
    check(type(data) is list and len(data) == 4 and type(data[0]) is str, '用例名称异常。')
    return data[0]


def _display_name(name):
    try:
        return label(name, 160, '用例名称')
    except ReviewError:
        return '〔名称已隐藏〕'


def _observed(item, raw):
    received = parse_json(raw.decode('utf-8'), '返回值', LIMIT)
    check(isinstance(received, dict), '结果格式错误。')
    reason = received.get('problem')
    if reason:
        check(isinstance(reason, str) and reason in PROBLEMS, '无法识别运行状态。')
        outcome = {'state': 'blocked', 'problem': reason}
        # Describe the scope of incomplete observations without granting any
        # pass credit. In particular, a skipped case can still be registered.
        cases = received.get('cases')
        if item['kind'] == 'suite' and type(cases) is list and 0 < len(cases) <= 2000:
            outcome['registered'] = len(cases)
            missing = received.get('without_assertion')
            if reason == 'no_assert' and type(missing) is int and 0 < missing <= len(cases):
                outcome['without_assertion'] = missing
        if type(received.get('skipped')) is int and 0 <= received['skipped'] <= 2000:
            outcome['skipped'] = received['skipped']
        if item['kind'] == 'suite' and isinstance(received.get('affected'), list):
            names = [_display_name(name) for name in received['affected'][:5] if isinstance(name, str)]
            if names:
                outcome['affected'] = names
        return outcome
    if item['kind'] == 'example':
        actual = received['actual']
        value = encode(actual).decode()
        if len(value) > 4096:
            return {'state': 'blocked', 'problem': 'output'}
        passed = equivalent(actual, parse_json(item['expected'], '预期结果'))
        return {'state': 'pass' if passed else 'fail', 'actual': value}

    cases, count = received['cases'], received['assertions']
    skipped, missing = received.get('skipped'), received.get('without_assertion', 0)
    check(
        type(cases) is list and len(cases) <= 2000 and type(count) is int
        and type(skipped) is int and skipped == 0
        and type(missing) is int and 0 <= missing <= len(cases),
        '用例统计不完整。',
    )
    # Many checks in one case must not compensate for a different empty case.
    if missing:
        return {'state': 'blocked', 'problem': 'no_assert', 'registered': len(cases), 'without_assertion': missing}
    if not cases or count < len(cases):
        return {'state': 'blocked', 'problem': 'no_assert' if cases else 'empty'}
    check(
        all(
            type(c) is list and len(c) == 2 and isinstance(c[0], str) and c[1] in ('failed', 'passed')
            for c in cases
        ),
        '用例数据不完整。',
    )
    names = [c[0] for c in cases]
    check(len(set(names)) == len(names), '用例名称有重复。')
    failed = [name for name, status in cases if status == 'failed']
    result = {
        'state': 'fail' if failed else 'pass',
        'total': len(cases),
        'failed': len(failed),
        'assertions': count,
        'suite': fingerprint(sorted(names)),
        'failure_set': fingerprint(sorted(failed)),
        'failures': [_display_name(_case_name(item, x)) for x in sorted(failed)[:5]],
    }
    for key in ('mock_checks', 'shared_checks'):
        value = received.get(key, 0)
        check(type(value) is int and 0 <= value <= count, '断言统计不完整。')
        if value:
            result[key] = value
    selector = item.get('selector')
    if selector:
        matches = [
            x
            for x in names
            if _case_name(item, x) == selector or (item['engine'] == 'python' and x.endswith('.' + selector))
        ]
        if len(matches) != 1:
            return dict(result, state='blocked', problem='case')
        result['target_failed'] = matches[0] in failed
    return result


def _once(item, cmd, seconds, interrupt, local=None, shared=(), *, machine=None):
    args = {'kind': item['kind'], 'path': item['path']}
    if item['kind'] == 'example':
        args.update(symbol=item['symbol'], args=parse_json(item['args'], '参数'))
    elif shared and item['engine'] == 'python':
        args['shared'] = shared
    cmd = cmd + _arguments(item['engine'], local)
    start = time.monotonic()
    exit_code = None
    try:
        if machine is not None:
            raw = local.guest.run(encode(args), *machine, seconds, interrupt)
            exit_code = 0
        else:
            exit_code, raw = invoke(
                cmd, data=encode(args), env=ENV, interrupt=interrupt, timeout=seconds, limit=LIMIT
            )
        if exit_code != 0:
            result = {'state': 'blocked', 'problem': 'exit'}
        else:
            result = _observed(item, raw)
    except TimeoutError:
        result = {'state': 'blocked', 'problem': 'timeout'}
    except OutputLimit:
        result = {'state': 'blocked', 'problem': 'output'}
    except (OSError, ValueError, KeyError, TypeError, ReviewError) as exc:
        if isinstance(exc, Cancelled):
            raise
        result = {'state': 'blocked', 'problem': 'machine' if machine is not None else 'incomplete'}
    if (result.get('problem') == 'metadata' and item['kind'] == 'suite' and local
            and local.history and item['path'] in local.history.options['tests']):
        result['problem'] = 'history'
    return dict(result, ms=round((time.monotonic() - start) * 1000), exit=exit_code)


def _combine(trials):
    if not trials or len(trials) < REPEATS:
        return {'state': 'blocked', 'problem': 'budget', 'trials': trials}
    comparable = [{k: v for k, v in t.items() if k != 'ms'} for t in trials]
    if any(trial != comparable[0] for trial in comparable[1:]):
        return {'state': 'blocked', 'problem': 'unstable', 'trials': trials}
    return dict(comparable[0], trials=trials)


def judge(item, left, right):
    if left['state'] == 'blocked' or right['state'] == 'blocked':
        return 'blocked', right.get('problem') or left.get('problem')
    if item['kind'] == 'suite' and left['suite'] != right['suite']:
        return 'blocked', 'suite'
    if item.get('selector') and left['state'] == 'fail' and not left.get('target_failed'):
        return 'blocked', 'unrelated'
    if right['state'] == 'fail':
        return ('missed' if left['state'] == 'fail' else 'regressed'), ''
    if item['goal'] == 'fix':
        return ('fixed', '') if left['state'] == 'fail' else ('blocked', 'already')
    return ('kept', '') if left['state'] == 'pass' else ('blocked', 'original')


def verdict(rows):
    statuses = {r['state'] for r in rows}
    if 'stopped' in statuses:
        return 'stopped'
    if statuses & {'regressed', 'missed', 'rejected'}:
        return 'failed'
    if 'blocked' in statuses or not statuses:
        return 'blocked'
    if 'pending' in statuses:
        return 'pending'
    if statuses <= {'kept', 'fixed', 'approved'} and statuses & {'fixed', 'kept'}:
        return 'passed'
    return 'blocked'


def _compile_packages(adapter, local, runtime, interrupt):
    sources = _package_sources(local)
    check(len(sources) == runtime.get('package_sources', 0), '依赖范围已变化，请重新核对。')
    if not sources:
        return
    (adapter / 'bytecode.py').write_text(probes.BYTECODE, encoding='utf-8')
    cmd = _bounds(adapter / 'templates', adapter, local) + _compiler()
    error = '无法在隔离区预编译依赖，请检查运行环境或缩小依赖范围。'
    try:
        code, raw = invoke(
            cmd, data=encode(sources), env=ENV, interrupt=interrupt,
            timeout=runtime['seconds'], limit=CACHE_LIMIT,
        )
    except (OSError, OutputLimit, TimeoutError):
        raise ReviewError(error) from None
    # Cache filenames are derived solely from the approved inputs. The host
    # does not unmarshal or execute any of the returned bytecode.
    end = raw.find(b'\n', 0, 32)
    check(code == 0 and end > 0 and re.fullmatch(rb'cpython-[0-9]+t?', raw[:end]), error)
    tag = raw[:end].decode('ascii')
    stream = memoryview(raw)
    start = end + 1
    for name in sources:
        interrupt()
        check(start + 4 <= len(raw), error)
        size = int.from_bytes(stream[start : start + 4], 'big')
        start += 4
        if size:
            check(size > 16 and start + size <= len(raw) and raw[start + 4 : start + 8] == b'\x03\0\0\0', error)
            src = adapter / 'packages' / name
            directory = src.parent / '__pycache__'
            directory.mkdir(exist_ok=True, mode=0o700)
            with (directory / f'{src.stem}.{tag}.pyc').open('xb') as target:
                target.write(stream[start : start + size])
            start += size
    check(start == len(raw), error)


def _prepare_adapter(adapter, local, runtime, interrupt):
    (adapter / 'counter.cjs').write_text(probes.COUNT_JS, encoding='utf-8')
    (adapter / 'check.cjs').write_text(probes.NODE, encoding='utf-8')
    (adapter / 'check.py').write_text(probes.PYTHON, encoding='utf-8')
    # git init inside a test gets an empty template, never the user's hooks or history.
    (adapter / 'templates/info').mkdir(parents=True)
    (adapter / 'templates/info/exclude').touch()
    if not local or not local.packages.files:
        return
    local.packages.materialize(adapter / 'packages', {}, interrupt)
    if 'python' in local.options:
        # A synthetic environment keeps sys.executable useful to subprocesses,
        # including those that discard PYTHONPATH. Only the system Python runs.
        version = re.match(r'Python (\d+\.\d+)', runtime['versions']['python'])
        check(version, '无法确认 Python 版本。')
        venv = adapter / 'venv'
        (venv / 'bin').mkdir(parents=True)
        for name in ('python', 'python3'):
            (venv / 'bin' / name).symlink_to(BIN['python'])
        (venv / 'pyvenv.cfg').write_text('home = /usr/bin\ninclude-system-site-packages = false\n')
        lib = venv / 'lib' / ('python' + version[1])
        lib.mkdir(parents=True)
        (lib / 'site-packages').symlink_to('/adapter/packages/python')
        _compile_packages(adapter, local, runtime, interrupt)


def execute(plan, old, new, progress, interrupt, runtime, local=None):
    pinned = overlay(plan)
    cases = plan['criteria']
    # A method imported from another test file is only eligible when its
    # reviewed bytes are identical across the entire comparison.
    shared = sorted(
        p for p, entry in old.files.items()
        if p.endswith('.py') and is_test(p) and new.files.get(p) == entry
        and pinned.get(p, entry.data) == entry.data
    )
    total = sum(r['kind'] != 'manual' for r in cases) * REPEATS * 2
    done = 0
    rows = []
    history = local.history if local else None
    deadline = time.monotonic() + runtime['budget']
    regular_deadline = time.monotonic() + EXTENDED_TOTAL if local and local.guest else deadline
    try:
        with tempfile.TemporaryDirectory(prefix='biscuit-accept-', dir='/tmp') as location:
            folder = Path(location)
            adapter = folder / 'adapter'
            adapter.mkdir(mode=0o700)
            _prepare_adapter(adapter, local, runtime, interrupt)
            commands = {}
            history_commands = {}
            for side, source in (('before', old), ('after', new)):
                source.materialize(folder / side, pinned, interrupt)
                commands[side] = _bounds(folder / side, adapter, local)
                if history:
                    # Only link files between our private, read-only snapshots.
                    # Unselected jobs must not even see a .git mount point.
                    dest = folder / (side + '-history')
                    shutil.copytree(folder / side, dest, copy_function=os.link)
                    history.materialize(dest, interrupt)
                    history_commands[side] = _bounds(dest, adapter, local)
            for item in cases:
                interrupt()
                if item['kind'] == 'manual':
                    rows.append({'key': item['key'], 'state': 'pending'})
                    continue
                trials = {side: [] for side in commands}
                scoped = history and item['kind'] == 'suite' and item['path'] in history.options['tests']
                guest = scoped and item['path'] in history.options['guest']
                selected = history_commands if scoped else commands
                for iteration in range(REPEATS):
                    for side, cmd in selected.items():
                        interrupt()
                        remaining = (deadline if guest else min(deadline, regular_deadline)) - time.monotonic()
                        if remaining <= 0:
                            break
                        progress(
                            {
                                'key': item['key'],
                                'side': side,
                                'repeat': iteration + 1,
                                'done': done,
                                'total': total,
                            }
                        )
                        if guest:
                            started = time.monotonic()
                            seconds = min(local.guest.summary['seconds'], remaining)
                            trial = _once(item, cmd, seconds, interrupt, local, shared,
                                          machine=(folder / (side + '-history'), adapter))
                            regular_deadline += time.monotonic() - started
                        else:
                            trial = _once(item, cmd, min(runtime['seconds'], remaining), interrupt, local, shared)
                        trials[side].append(trial)
                        done += 1
                left = _combine(trials['before'])
                right = _combine(trials['after'])
                state, problem = judge(item, left, right)
                rows.append(
                    {'key': item['key'], 'state': state, 'problem': problem, 'before': left, 'after': right}
                )
            interrupt()
    except Cancelled:
        rows.extend({'key': i['key'], 'state': 'stopped'} for i in cases[len(rows) :])
        if rows and not any(row['state'] == 'stopped' for row in rows):
            rows[-1].update(state='stopped', problem='cancelled')
    return rows

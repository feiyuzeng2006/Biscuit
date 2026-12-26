"""Read exact Git blobs and regular working files. No checkout, filters or archive."""

import os
import re
import stat
import sys
import time
from dataclasses import dataclass
from pathlib import Path

from .. import permissions, taskstate, verification
from .common import ReviewError, check, digest, fingerprint, relative
from .process import OutputLimit, invoke

MAX_FILES = 20_000
MAX_BYTES = 192 * 1024 * 1024
MAX_LIST = 8 * 1024 * 1024
HASH = re.compile(r'(?:[a-f0-9]{40}|[a-f0-9]{64})')
PRIVATE = re.compile(
    r'(?:^|/)(?:\.npmrc|\.pypirc|\.git-credentials|\.docker|\.kube|\.aws|\.azure|'
    r'\.gcloud|\.secrets?|secrets?|credentials|models\.json|service[-_]?account)(?:$|[/.])'
    r'|\.(?:pem|key|p12|pfx|jks|kdbx|keystore|license)$',
    re.IGNORECASE,
)
SKIP = {
    '.git',
    '__pycache__',
    '.pytest_cache',
    '.venv',
    'node_modules',
    '.tox',
    '.mypy_cache',
    '.ruff_cache',
    '.cache',
    'venv',
}
TEST = re.compile(
    r'(?:^|/)(?:(?:tests?|spec|__tests__)/.*|(?:test_|spec_).*|'
    r'.*(?:[._-](?:test|spec)s?))\.(?:[mc]?[jt]sx?|py|go|rs|java|rb|php)$',
    re.IGNORECASE,
)
GIT_ENV = {
    'PATH': '/usr/bin:/bin',
    'HOME': '/nonexistent',
    'LANG': 'C',
    'LC_ALL': 'C',
    'GIT_CONFIG_NOSYSTEM': '1',
    'GIT_CONFIG_GLOBAL': '/dev/null',
    'GIT_NO_REPLACE_OBJECTS': '1',
    'GIT_NO_LAZY_FETCH': '1',
    'GIT_OPTIONAL_LOCKS': '0',
    'GIT_TERMINAL_PROMPT': '0',
    'GIT_ALLOW_PROTOCOL': '',
}
GIT = [
    '/usr/bin/git',
    '--no-optional-locks',
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'core.untrackedCache=false',
    '-c',
    'core.pager=cat',
    '-c',
    'core.attributesFile=/dev/null',
    '-c',
    'safe.bareRepository=explicit',
]


def is_test(path):
    return bool(TEST.search(path))


@dataclass(frozen=True)
class Entry:
    data: bytes
    executable: bool
    sha: str


class Snapshot:
    def __init__(self, commit, entries, omitted):
        self.files = entries
        self.hash = fingerprint([(p, f.sha, f.executable) for p, f in sorted(entries.items())])
        self.info = {'commit': commit, 'sha': self.hash, 'files': len(entries), 'omitted': omitted}

    def materialize(self, dest, overlay, interrupt):
        dest.mkdir(mode=0o700)
        for path, item in self.files.items():
            if path not in overlay:
                interrupt()
                self._put(dest, path, item.data, item.executable)
        for path, data in overlay.items():
            self._put(dest, path, data, False)

    @staticmethod
    def _put(dest, path, data, executable):
        out = dest / relative(path)
        out.parent.mkdir(exist_ok=True, parents=True)
        with out.open('xb') as f:
            f.write(data)
        out.chmod(0o500 if executable else 0o400)


class Repository:
    def __init__(self, root, interrupt=lambda: None):
        self.root = Path(root).resolve()
        self.interrupt = interrupt
        check(sys.platform == 'linux' and os.path.isfile(GIT[0]), '此预览版需要 Linux 和系统 Git。')
        check(
            (self.root / '.git').exists() and not (self.root / '.git').is_symlink(),
            '请打开含有提交的 Git 项目根目录。',
        )
        self.identity = taskstate.workspace_id(self.root)
        self.rules = tuple(s for s in permissions.load()['deny'] if isinstance(s, str))
        check(not self.denied('list_files', str(self.root), '.', '*'), '目录读取被权限设置禁用。')
        top = os.fsdecode(self.git('rev-parse', '--show-toplevel')).removesuffix('\n')
        check(top == str(self.root), '请直接打开 Git 项目根目录。')

    def denied(self, tool, *values):
        return any(permissions.matches(rule, tool, value) for rule in self.rules for value in values)

    def git(self, *args, data=b'', limit=MAX_LIST, message='无法安全读取 Git 版本，请检查仓库。'):
        action = ' '.join(args)
        check(
            not self.denied('git', args[0], action)
            and not self.denied('bash', 'git ' + action, '/usr/bin/git ' + action),
            '本地权限设置禁止读取这一 Git 版本。',
        )
        try:
            code, out = invoke(
                [*GIT, '-C', str(self.root), *args],
                env=GIT_ENV,
                interrupt=self.interrupt,
                data=data,
                limit=limit,
                timeout=15,
            )
        except (OSError, OutputLimit):
            raise ReviewError('读取 Git 超时或超过容量限制，请检查本地仓库。') from None
        check(code == 0, message)
        return out

    def resolve(self, ref='HEAD'):
        check(
            isinstance(ref, str) and re.fullmatch(r'HEAD(?:~[0-9]{1,5})?|[a-fA-F0-9]{7,64}', ref),
            '请输入 HEAD、HEAD~1 或提交哈希。',
        )
        sha = (
            self.git(
                'rev-parse',
                '--verify',
                '--end-of-options',
                ref + '^{commit}',
                message='找不到旧版提交。请检查输入或先在项目中创建一次提交。',
            )
            .strip()
            .decode()
        )
        check(HASH.fullmatch(sha), 'Git 提交格式异常。')
        return sha

    def recent(self):
        rows = self.git(
            'rev-list',
            '--first-parent',
            '--max-count=12',
            'HEAD',
            message='还没有旧版提交。创建一次 Git 提交后，即可对照工作区运行。',
        )
        return [s for s in rows.decode().splitlines() if HASH.fullmatch(s)]

    def allowed(self, path):
        return not SKIP.intersection(path.split('/')) and self.permitted(path)

    def permitted(self, path):
        """Path policy shared by source snapshots and explicit local dependency reads."""
        return not PRIVATE.search(path) and self.readable(path)

    def readable(self, path):
        """Always enforce hard path restrictions and the user's read/list rules."""
        full = str(self.root / path)
        return not (
            path.endswith(('.pyc', '.pyo'))
            or permissions.DENY_PATHS.search(full)
            or self.denied('read_file', path, full, './' + path)
            or any(
                self.denied('list_files', str(d), str(self.root / d)) for d in Path(path).parents if self.rules
            )
        )

    @staticmethod
    def _path(raw):
        try:
            return relative(raw.decode('utf-8'))
        except UnicodeError:
            raise ReviewError('项目含非 UTF-8 路径，无法确认检查范围。') from None

    def baseline(self, ref):
        commit = self.resolve(ref)
        headers = self.git('ls-tree', '-rlz', commit)
        rows = {}
        total = omitted = 0
        for line in headers.rstrip(b'\0').split(b'\0') if headers else ():
            meta, name = line.split(b'\t', 1)
            path = self._path(name)
            mode, kind, oid, size = meta.split()
            if not self.allowed(path) or mode == b'120000':
                omitted += 1
                continue
            check(kind == b'blob' and mode in (b'100644', b'100755'), '暂不支持带有 Git 子模块的项目。')
            check(HASH.fullmatch(oid.decode()) and path not in rows, 'Git 对象信息异常。')
            total += int(size)
            check(total <= MAX_BYTES and len(rows) < MAX_FILES, '单个版本最多 2 万个文件、192 MiB。')
            rows[path] = (mode == b'100755', oid, int(size))
        entries = {}
        if rows:
            data = b''.join(oid + b'\n' for _, oid, _ in rows.values())
            blobs = self.git('cat-file', '--batch', data=data, limit=total + MAX_LIST)
            start = 0
            for path, (executable, oid, size) in rows.items():
                self.interrupt()
                header = oid + b' blob ' + str(size).encode() + b'\n'
                check(blobs.startswith(header, start), '旧版对象不可读取。')
                start += len(header)
                raw = blobs[start : start + size]
                check(blobs[start + size : start + size + 1] == b'\n', '旧版对象不完整。')
                entries[path] = Entry(raw, executable, digest(raw))
                start += size + 1
            check(start == len(blobs), '旧版对象数据异常。')
        return Snapshot(commit, entries, omitted)

    def _inventory(self):
        head = self.resolve()
        index = self.git('ls-files', '-z', '--stage')
        for line in index.split(b'\0'):
            if line:
                meta = line.split(b'\t', 1)[0]
                check(
                    not meta.startswith(b'160000 ') and meta.endswith(b' 0'),
                    '请先解决 Git 合并冲突。预览版暂不支持子模块。',
                )
        paths = self.git('ls-files', '-z', '--cached', '--others', '--exclude-standard')
        return head, index, paths

    def working(self):
        before = self._inventory()
        head, _, paths = before
        entries = {}
        omitted = total = 0
        deadline = time.monotonic() + 20
        for name in sorted(set(paths.split(b'\0')) - {b''}):
            self.interrupt()
            check(time.monotonic() < deadline, '扫描工作区超时，请使用较小的项目。')
            path = self._path(name)
            if not self.allowed(path):
                omitted += 1
                continue
            try:
                raw, st = verification._read_safe(self.root / path, MAX_BYTES - total, self.interrupt)
            except FileNotFoundError:
                continue  # tracked deletion
            except OSError as exc:
                import errno

                if exc.errno == errno.ELOOP:
                    omitted += 1
                    continue
                raise ReviewError('无法安全读取工作区，请检查目录、链接和文件权限。') from None
            except ValueError:
                raise ReviewError('文件变化、非常规文件或单个版本超过 192 MiB，请检查工作区。') from None
            check(len(entries) < MAX_FILES, '单个版本最多 2 万个文件。')
            total += len(raw)
            entries[path] = Entry(raw, bool(st.st_mode & stat.S_IXUSR), digest(raw))
        check(
            before == self._inventory() and self.identity == taskstate.workspace_id(self.root),
            '扫描期间项目发生变化，请重新核对。',
        )
        return Snapshot(head, entries, omitted)


def changed(old, new):
    return [p for p in sorted(old.files.keys() | new.files.keys()) if old.files.get(p) != new.files.get(p)]

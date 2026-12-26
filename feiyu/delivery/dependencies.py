"""Optional, local-only input to a run. Never read dependency paths from shared criteria."""

import os
import re
import stat
import time
from dataclasses import dataclass
from pathlib import PurePosixPath

from .. import verification
from . import public_modules
from .common import ReviewError, check, digest, relative
from .history import History
from .history import capture as capture_history
from .repository import PRIVATE, Entry, Snapshot

MAX_BYTES = 128 * 1024 * 1024
MAX_FILES = 20_000
MAX_ENTRIES = 80_000
MAX_SECONDS = 20
MAX_DEPTH = 32


@dataclass(frozen=True)
class LocalInputs:
    options: dict
    packages: Snapshot
    verified_modules: int = 0
    history: History | None = None
    guest: object = None

    @property
    def extended(self):
        return self.options.get('extended', False)

    def summary(self):
        result = {
            'options': self.options,
            'sha': self.packages.hash,
            'files': len(self.packages.files),
            'bytes': sum(len(f.data) for f in self.packages.files.values()),
            'verified_modules': self.verified_modules,
        }
        if self.history:
            result['history'] = self.history.summary
        if self.guest:
            result['guest'] = self.guest.summary
        return result


def _target(engine, directory):
    parts = relative(directory).split('/')
    check(len(parts) <= MAX_DEPTH, '依赖目录层级过深。')
    if engine == 'python':
        check(parts[-1] in ('site-packages', 'dist-packages'), '请填写项目内的 site-packages 或 dist-packages 目录。')
        return 'python'
    if parts[-1] == 'node_modules':
        return 'node_modules'
    check(
        len(parts) > 1 and parts[-2] == 'node_modules' and re.fullmatch(r'@?[\w-][\w.-]*', parts[-1]),
        '请填写项目内的 node_modules 目录或其下的一个包或作用域。',
    )
    return 'node_modules/' + parts[-1]


def _include(engine, name):
    if engine == 'node':
        return name.endswith(('.js', '.cjs', '.mjs', '.node', '.json', '.wasm'))
    return (
        name.endswith(('.py', '.so'))
        or re.search(r'\.so(?:\.[0-9]+)+$', name)
        or name == 'METADATA'
    )


def _verified_modules(repo, directory, entries):
    """Admit a fixed set of redistributable source bytes, never a private directory.

    Normal dependency traversal skips sensitive names, even in public SDK code.
    Probe only the individually pinned paths after identifying the selected wheel.
    An absent, denied, linked or changed file leaves the entire set filtered.
    """
    for path, expected in public_modules.ANCHORS.items():
        found = entries.get('python/' + path)
        if not found or found.sha != expected:
            return {}
    accepted = {}
    for path, (length, expected) in public_modules.MODULES.items():
        check(path.endswith('.py') and PRIVATE.search(path), '公开依赖清单格式异常。')
        source = relative(directory + '/' + path)
        # Check every ancestor even though we never enumerate the private folders.
        if not all(repo.readable(str(p)) for p in PurePosixPath(source).parents if str(p) != '.'):
            return {}
        if not repo.readable(source):
            return {}
        try:
            raw, _ = verification._read_safe(repo.root / source, length, repo.interrupt)
        except (OSError, ValueError):
            return {}
        if len(raw) != length or digest(raw) != expected:
            return {}
        accepted['python/' + path] = Entry(raw, False, expected)
    return accepted


def capture(repo, requested, items, old, new):
    """Copy only regular package files. No activation, .pth processing, installation or host bind."""
    if requested is None or requested == {}:
        return None
    check(type(requested) is dict and requested.keys() <= {'extended', 'python', 'node', 'history'}, '未知的运行选项。')
    check(type(requested.get('extended', False)) is bool, '请检查运行时限。')
    options = {'extended': True} if requested.get('extended') else {}
    revision = guest = None
    if 'history' in requested:
        revision = capture_history(repo, requested['history'], items, bool(options))
        options['history'] = revision.options
        if revision.options['guest']:
            from . import offline_vm

            guest = offline_vm.capture(repo)
    entries = {}
    size = scanned = verified = 0
    deadline = time.monotonic() + MAX_SECONDS
    # Never substitute an installed copy for an absent module of the project under test.
    project = {
        path.split('/')[0].removesuffix('.py')
        for snap in (old, new)
        for path in snap.files
        if path.endswith('.py')
    }

    def inspect(engine, source, dest, depth):
        nonlocal size, scanned
        repo.interrupt()
        check(depth <= MAX_DEPTH and time.monotonic() < deadline, '依赖目录过大或层级过深，请缩小范围。')
        check(
            repo.permitted(source) and not repo.denied('list_files', source, './' + source, str(repo.root / source)),
            '项目权限不允许读取此依赖目录。',
        )
        fd = verification._secure_open(repo.root / source)
        try:
            check(stat.S_ISDIR(os.fstat(fd).st_mode), '请指定项目内的依赖目录。')
            with os.scandir(fd) as files:
                for file in files:
                    repo.interrupt()
                    scanned += 1
                    check(scanned <= MAX_ENTRIES, '依赖目录条目过多，请指定更小的目录。')
                    check(time.monotonic() < deadline, '核对依赖超时，请缩小范围。')
                    name = file.name
                    if name.startswith('.') or name in {'__pycache__', 'direct_url.json'}:
                        continue
                    if engine == 'python' and not depth and (
                        name.removesuffix('.py') in project
                        or name.split('.')[0] in {'sitecustomize', 'usercustomize'}
                    ):
                        continue
                    path = relative(source + '/' + name)
                    target = dest + '/' + name
                    if not repo.permitted(path) or file.is_symlink():
                        continue
                    if file.is_dir(follow_symlinks=False):
                        inspect(engine, path, target, depth + 1)
                    elif file.is_file(follow_symlinks=False) and _include(engine, name):
                        check(len(entries) < MAX_FILES, '依赖文件超过 2 万个，请缩小范围。')
                        raw, _ = verification._read_safe(repo.root / path, MAX_BYTES - size, repo.interrupt)
                        size += len(raw)
                        entries[target] = Entry(raw, False, digest(raw))
        finally:
            os.close(fd)

    for engine in ('python', 'node'):
        if engine not in requested:
            continue
        check(any(r.get('engine') == engine for r in items), '这份标准未使用所选运行环境。')
        directory = requested[engine]
        dest = _target(engine, directory)
        start = len(entries)
        try:
            inspect(engine, directory, dest, 0)
        except (OSError, ValueError):
            raise ReviewError('无法核对依赖。请检查目录、链接、读取权限和 128 MiB 总大小上限。') from None
        if engine == 'python':
            extra = _verified_modules(repo, directory, entries)
            verified = len(extra)
            size += sum(len(f.data) for f in extra.values())
            check(len(entries) + verified <= MAX_FILES and size <= MAX_BYTES, '依赖超过文件或容量上限。')
            entries.update(extra)
        check(len(entries) > start, '所选目录没有可读取的包文件。')
        options[engine] = directory
    return LocalInputs(options, Snapshot('', entries, 0), verified, revision, guest) if options else None

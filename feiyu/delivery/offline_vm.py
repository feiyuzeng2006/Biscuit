"""Opt-in, offline KVM runner for Python tests which launch their own sandbox.

Use trusted system tools only. Boot a fresh RAM filesystem for each trial. No
disk, guest agent, network adapter, host filesystem share or reusable guest
state. A missing prerequisite never causes a retry in a weaker environment.
"""

import base64
import io
import os
import re
import stat
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path

from .. import permissions, verification
from .common import ReviewError, check, digest, fingerprint
from .guest import INIT
from .process import OutputLimit, invoke

SECONDS = 900
QEMU = '/usr/bin/qemu-system-x86_64'
LOADER = '/usr/lib/ld-linux-x86-64.so.2'
ENV = {'PATH': '/usr/bin:/bin', 'HOME': '/nonexistent', 'LANG': 'C'}
REQUIRED = '离线虚拟机需要 Linux x86-64、KVM、系统内核与 QEMU。也可取消虚拟机选项。'
UNAVAILABLE = '无法启动断网虚拟机或内层隔离。请检查 KVM 权限和系统工具。'
INVALID = '无法核对离线虚拟机的系统文件。'
TOO_LARGE = '离线虚拟机镜像超出容量，请缩小依赖或历史范围。'
LIMIT = 512 * 1024 * 1024


class _Initramfs:
    """Write uncompressed Linux newc. Only fixed system entries can be links/devices."""

    def __init__(self, stream):
        self.stream = stream
        self.names = set()

    def put(self, name, data=b'', mode=0o100444, device=(0, 0)):
        check(name not in self.names and not {'', '.', '..'}.intersection(name.split('/')), INVALID)
        parent = name.rpartition('/')[0]
        if parent and parent not in self.names:
            self.put(parent, mode=0o40755)
        self.names.add(name)
        path = name.encode() + b'\0'
        fields = (len(self.names), mode, 0, 0, 1, 0, len(data), 0, 0, *device, len(path), 0)
        check(len(path) <= 4096 and self.stream.tell() + len(path) + len(data) + 128 < LIMIT, TOO_LARGE)
        self.stream.write(b'070701' + b''.join(b'%08x' % x for x in fields) + path)
        self.stream.write(bytes(-self.stream.tell() % 4))
        self.stream.write(data)
        self.stream.write(bytes(-self.stream.tell() % 4))

    def tree(self, root, target, interrupt):
        for file in sorted(root.rglob('*')):
            interrupt()
            check(not file.is_symlink(), INVALID)
            path = target + '/' + file.relative_to(root).as_posix()
            if file.is_dir():
                self.put(path, mode=0o40755)
            else:
                data, info = verification._read_safe(file, LIMIT - self.stream.tell(), interrupt)
                self.put(path, data, 0o100555 if info.st_mode & 0o100 else 0o100444)

    def finish(self):
        self.put('TRAILER!!!', mode=0)
        self.stream.write(bytes(-self.stream.tell() % 512))


def _command(folder):
    return [
        '/usr/bin/bwrap', '--unshare-all', '--unshare-user', '--disable-userns', '--new-session',
        '--die-with-parent', '--clearenv', '--cap-drop', 'ALL',
        '--setenv', 'PATH', '/usr/bin', '--setenv', 'HOME', '/tmp', '--setenv', 'LANG', 'C',
        '--ro-bind', '/usr/bin', '/usr/bin', '--ro-bind', '/usr/lib', '/usr/lib',
        '--symlink', 'usr/lib', '/lib64', '--symlink', 'usr/lib', '/lib',
        '--proc', '/proc', '--dev', '/dev', '--dev-bind', '/dev/kvm', '/dev/kvm',
        '--size', '33554432', '--tmpfs', '/tmp', '--ro-bind', str(folder), '/boot',
        '--remount-ro', '/', '--', '/usr/bin/prlimit', '--nofile=512', '--core=0',
        '--as=5368709120', '--nproc=64', '--', QEMU, '-no-user-config', '-nodefaults',
        '-display', 'none', '-net', 'none', '-monitor', 'none', '-serial', 'stdio', '-no-reboot',
        '-L', '/boot', '-bios', '/boot/bios-256k.bin', '-machine', 'pc,accel=kvm',
        '-cpu', 'host', '-smp', '2', '-m', '2048',
        '-sandbox', 'on,obsolete=deny,elevateprivileges=deny,spawn=deny,resourcecontrol=deny',
        '-kernel', '/boot/kernel', '-initrd', '/boot/initrd',
        '-append', 'console=ttyS0,115200 loglevel=3 quiet panic=-1 random.trust_cpu=on',
    ]


def launchers():
    args = _command('boot')
    return [args[args.index(QEMU):], ['/venv/bin/python3', '-I', '-S', '-B', '/adapter/check.py']]


def _frame(raw):
    lines = [line[9:] for line in raw.splitlines() if line.startswith(b'BISCUIT1 ')]
    check(len(lines) == 1 and lines[0], UNAVAILABLE)
    return base64.b64decode(lines[0], validate=True)


@dataclass(frozen=True)
class Machine:
    kernel: bytes
    firmware: dict
    system: bytes
    version: str
    summary: dict

    def run(self, request, job, adapter, seconds, interrupt):
        start = time.monotonic()
        with tempfile.TemporaryDirectory(prefix='biscuit-offline-', dir='/tmp') as location:
            folder = Path(location)
            (folder / 'kernel').write_bytes(self.kernel)
            for name, data in self.firmware.items():
                (folder / name).write_bytes(data)
            with (folder / 'initrd').open('xb') as output:
                output.write(self.system)
                files = _Initramfs(output)
                files.put('request', request, mode=0o100400)
                if job is not None:
                    files.tree(job, 'job', interrupt)
                    files.put('adapter/check.py', (adapter / 'check.py').read_bytes())
                    packages = adapter / 'packages/python'
                    if packages.is_dir():
                        files.tree(packages, f'venv/lib/python{self.version}/site-packages', interrupt)
                files.finish()
            timeout = seconds - (time.monotonic() - start)
            if timeout <= 0:
                raise TimeoutError
            code, raw = invoke(_command(folder), env=ENV, timeout=timeout, limit=524288, interrupt=interrupt)
            check(code == 0, UNAVAILABLE)
            return _frame(raw)


def _trusted(repo, file, limit=64 * 1024 * 1024):
    """Never run the loader on a project file, user package or untrusted symlink target."""
    real = file.resolve(strict=True)
    check(real.is_relative_to('/usr') and repo.readable(str(file)) and repo.readable(str(real)), INVALID)
    for path in (real, *real.parents):
        info = path.stat()
        check(info.st_uid == 0 and not info.st_mode & 0o022, INVALID)
    return verification._read_safe(real, limit, repo.interrupt)[0]


def _system(repo, version):
    stream = io.BytesIO()
    archive = _Initramfs(stream)
    for name in ('proc', 'dev', 'sys', 'tmp', 'var/tmp', 'venv', 'adapter/templates/info', 'job'):
        archive.put(name, mode=0o40755)
    archive.put('dev/console', mode=0o20600, device=(5, 1))
    for name in ('bin', 'lib', 'lib64'):
        archive.put(name, b'usr/' + name[:3].encode(), 0o120777)
    for name in ('python', 'python3'):
        archive.put('venv/bin/' + name, b'/usr/bin/python3', 0o120777)
    archive.put('venv/pyvenv.cfg', b'home = /usr/bin\ninclude-system-site-packages = false\n')
    archive.put('adapter/packages/python', f'/venv/lib/python{version}/site-packages'.encode(), 0o120777)
    archive.put('init', INIT.encode(), 0o100555)
    binaries = [Path('/usr/bin') / x for x in (
        'python3', 'git', 'bwrap', 'prlimit', 'true', 'sh', 'bash', 'env', 'grep', 'cat', 'uname',
    )]
    for file in binaries:
        archive.put(str(file)[1:], _trusted(repo, file), 0o100555)
    # Never include the system site-packages or preexisting bytecode.
    stdlib = Path('/usr/lib/python' + version)
    for path, dirs, files in os.walk(stdlib):
        dirs[:] = sorted(set(dirs) - {
            'site-packages', 'dist-packages', '__pycache__', 'tests', 'test',
            'idlelib', 'tkinter', 'turtledemo', 'ensurepip', 'Tools',
        })
        for name in sorted(files):
            if name.startswith('_tkinter.') or not name.endswith(('.py', '.so', '.txt')):
                continue
            file = Path(path) / name
            archive.put(str(file)[1:], _trusted(repo, file))
            if name.endswith('.so'):
                binaries.append(file)
    libraries = {Path(LOADER)}
    # Compatibility sonames used by binary Python wheels. Project .so files
    # must never be handed to a dynamic linker or imported on the host.
    for name in ('libgcc_s.so.1', 'libstdc++.so.6', 'libgomp.so.1', 'librt.so.1', 'libdl.so.2',
                 'libpthread.so.0', 'libutil.so.1', 'libresolv.so.2', 'libnss_files.so.2', 'libnss_dns.so.2'):
        file = Path('/usr/lib') / name
        if file.is_file():
            libraries.add(file)
    for file in binaries:
        code, raw = invoke([LOADER, '--list', str(file)], env=ENV, timeout=3, limit=65536, interrupt=repo.interrupt)
        check(code == 0, INVALID)
        for lib in re.findall(rb' (/[^ \n]+) \(0x', raw):
            libraries.add(Path(os.fsdecode(lib)))
    for lib in sorted(libraries):
        name = 'usr/lib/' + lib.name
        if name not in archive.names:
            archive.put(name, _trusted(repo, lib), 0o100555)
    archive.finish()
    return stream.getvalue()


def capture(repo):
    """Measure the approved system runtime before the user confirms the run."""
    try:
        check(os.uname().machine == 'x86_64' and os.access('/dev/kvm', os.R_OK | os.W_OK), REQUIRED)
        check(repo.readable('/dev/kvm') and stat.S_ISCHR(os.stat('/dev/kvm').st_mode), REQUIRED)
        kernels = sorted(Path('/usr/lib/modules').glob('*/vmlinuz'))
        current = Path('/usr/lib/modules') / os.uname().release / 'vmlinuz'
        check(current in kernels or len(kernels) == 1, REQUIRED)
        kernel = current if current in kernels else kernels[0]
        for tool in (QEMU, LOADER, '/usr/bin/python3', '/usr/bin/bwrap', '/usr/bin/prlimit', '/usr/bin/git'):
            for command in (tool, os.path.basename(tool)):
                check(permissions.verdict('bash', {'command': command}) != 'deny', '权限设置禁止启动离线虚拟机。')
        args = _command('boot')
        for executable in (args[0], '/usr/bin/prlimit', QEMU):
            cmd = args[args.index(executable):]
            for name in (executable, os.path.basename(executable)):
                check(permissions.verdict('bash', {'command': ' '.join([name, *cmd[1:]])}) != 'deny',
                      '权限设置禁止启动离线虚拟机。')
        tools = {p: digest(_trusted(repo, Path(p))) for p in (QEMU, LOADER, '/usr/bin/python3')}
        firmware = {name: _trusted(repo, Path('/usr/share/qemu') / name, 1024 * 1024)
                    for name in ('bios-256k.bin', 'kvmvapic.bin', 'linuxboot_dma.bin')}
        code, text = invoke(['/usr/bin/python3', '-I', '-S', '--version'], env=ENV, timeout=3, limit=100,
                            interrupt=repo.interrupt)
        version = re.match(rb'Python (\d+\.\d+)', text)
        check(code == 0 and version, REQUIRED)
        short = version[1].decode()
        image, system = _trusted(repo, kernel), _system(repo, short)
        info = {
            'kernel': kernel.parent.name,
            'seconds': SECONDS,
            'sha': fingerprint([args, tools, digest(image), digest(system),
                                {name: digest(data) for name, data in firmware.items()}]),
        }
        return Machine(image, firmware, system, short, info)
    except (OSError, OutputLimit, ValueError):
        raise ReviewError(REQUIRED) from None

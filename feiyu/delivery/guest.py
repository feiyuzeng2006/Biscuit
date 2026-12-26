"""Fixed Linux init program for the optional disposable Python test machine.

The privileged part mounts only guest pseudo-filesystems. No project or package
is on its import path. Only the unprivileged child receives the test request.
"""

INIT = r"""#!/usr/bin/python3 -ISB
import base64
import compileall
import ctypes
import os
import subprocess
import sysconfig

libc = ctypes.CDLL(None, use_errno=True)


def run():
    for kind, name in ((b'devtmpfs', b'/dev'), (b'proc', b'/proc'), (b'sysfs', b'/sys')):
        if libc.mount(kind, name, kind, 0, None):
            return None
    for path in ('/job', '/job/.git'):
        if os.path.isdir(path):
            os.chown(path, 1000, 1000)
    # Another user namespace is permitted *inside this machine only*. The
    # outer host sandbox keeps --disable-userns and exposes no shared folder.
    args = ['/usr/bin/bwrap', '--unshare-all', '--unshare-user', '--die-with-parent',
            '--new-session', '--cap-drop', 'ALL']
    for name in ('/usr', '/venv', '/job', '/adapter'):
        args += ['--ro-bind', name, name]
    args += [
        '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib', '/lib64',
        '--proc', '/proc', '--dev', '/dev', '--size', '536870912', '--tmpfs', '/tmp',
        '--size', '16777216', '--tmpfs', '/var/tmp', '--remount-ro', '/', '--chdir', '/job',
        '--', '/usr/bin/prlimit', '--nproc=64', '--fsize=134217728', '--as=2147483648',
        '--nofile=512', '--core=0', '--cpu=600', '--',
    ]
    env = dict(LANG='C.UTF-8', HOME='/tmp', PATH='/venv/bin:/usr/bin:/bin', TZ='UTC',
               GIT_TEMPLATE_DIR='/adapter/templates', GIT_ALLOW_PROTOCOL='', GIT_CONFIG_NOSYSTEM='1',
               GIT_CONFIG_GLOBAL='/dev/null', GIT_OPTIONAL_LOCKS='0', GIT_NO_LAZY_FETCH='1')
    has_request = os.path.getsize('/request') > 0
    if has_request:
        # Repeated SDK children import the stdlib under their own deadlines.
        # Compile only the trusted guest stdlib in RAM, never the test tree
        # or virtualenv. No host stdlib cache is copied or reused.
        stdlib = sysconfig.get_path('stdlib')
        if not stdlib.startswith('/usr/lib/python') or not compileall.compile_dir(stdlib, quiet=2, force=True):
            return None
        args += ['/venv/bin/python3', '-I', '-S', '-B', '/adapter/check.py']
    else:
        # During preflight no project, dependency, history, or test input exists.
        args += ['/usr/bin/bwrap', '--unshare-all', '--die-with-parent', '--ro-bind', '/usr', '/usr',
                 '--ro-bind', '/lib', '/lib', '--ro-bind', '/lib64', '/lib64',
                 '--proc', '/proc', '--dev', '/dev', '--', '/usr/bin/true']
    with open('/request', 'rb') as request, subprocess.Popen(
        args, env=env, stdin=request, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        close_fds=True, user=1000, group=1000, extra_groups=(),
    ) as check:
        raw = check.stdout.read(262145)
        if len(raw) > 262144:
            check.kill()
            return b'{"problem":"output"}'
        if check.wait() != 0:
            return b'{"problem":"exit"}'
        return raw if has_request else b'ready'


try:
    result = run()
    if result:
        with open('/dev/ttyS0', 'wb', buffering=0) as serial:
            line = b'\nBISCUIT1 ' + base64.b64encode(result) + b'\n'
            while line:
                line = line[serial.write(line):]
            import termios
            termios.tcdrain(serial)
except BaseException:
    pass
finally:
    libc.reboot(0x4321fedc)
"""

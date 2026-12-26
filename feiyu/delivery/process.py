"""Bounded, cancellable I/O for Git and isolated adapters (Linux only)."""

import os
import selectors
import signal
import subprocess
import time


class OutputLimit(Exception):
    pass


def invoke(args, *, data=b'', timeout, limit, interrupt, env):
    interrupt()
    deadline = time.monotonic() + timeout
    with selectors.DefaultSelector() as events:
        proc = subprocess.Popen(
            args,
            env=env,
            cwd='/',
            start_new_session=True,
            stdin=subprocess.PIPE if data else subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
        )
        output = bytearray()
        try:
            events.register(proc.stdout, selectors.EVENT_READ)
            pending = memoryview(data)
            if pending:
                events.register(proc.stdin, selectors.EVENT_WRITE)
            while True:
                interrupt()
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError
                if not events.get_map():
                    try:
                        return proc.wait(min(remaining, 0.075)), bytes(output)
                    except subprocess.TimeoutExpired:
                        continue
                for key, _ in events.select(min(remaining, 0.075)):
                    if key.fileobj is proc.stdin:
                        try:
                            pending = pending[os.write(key.fd, pending[:4096]) :]
                        except BrokenPipeError:
                            pending = pending[:0]
                        if not pending:
                            events.unregister(key.fd)
                            proc.stdin.close()
                        continue
                    chunk = os.read(key.fd, min(65536, limit + 1 - len(output)))
                    if not chunk:
                        events.unregister(key.fd)
                    output.extend(chunk)
                    if len(output) > limit:
                        raise OutputLimit
        finally:
            if proc.poll() is None:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                proc.wait()
            if proc.stdin:
                proc.stdin.close()
            proc.stdout.close()

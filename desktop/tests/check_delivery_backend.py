"""Validate the embedded license policy using the actual trusted stdio endpoint."""

import json
import os
import subprocess
import sys
import tempfile
import threading
from pathlib import Path


def run(binary, kind):
    with tempfile.TemporaryDirectory(prefix='biscuit-delivery-payload-') as temporary:
        root = Path(temporary)
        workspace = root / 'work'
        workspace.mkdir()
        env = dict(
            os.environ,
            HOME=temporary,
            XDG_CONFIG_HOME=str(root / 'config'),
            XDG_STATE_HOME=str(root / 'state'),
            XDG_DATA_HOME=str(root / 'data'),
            XDG_CACHE_HOME=str(root / 'cache'),
            FEIYU_DISABLE_UPDATE_CHECK='1',
        )
        for key in list(env):
            if key.upper().endswith(('_KEY', '_TOKEN', '_SECRET')):
                env.pop(key)
        request = json.dumps({'op': 'delivery', 'ticket': 'delivery-boot', 'action': 'list'}) + '\n'
        # Keep stdin open through the response. Closing it cancels queued desktop operations.
        with subprocess.Popen(
            [binary, '--serve', '--own-window', '-w', str(workspace)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            cwd=workspace,
            env=env,
        ) as proc:
            timer = threading.Timer(30, proc.kill)
            timer.start()
            try:
                proc.stdin.write(request.encode())
                proc.stdin.flush()
                for line in proc.stdout:
                    event = json.loads(line)
                    if event.get('kind') == 'delivery' and event.get('ticket') == 'delivery-boot':
                        break
                else:
                    raise AssertionError('No reply to the delivery request')
                assert 'data' in event, event.get('error')
                access = event['data']['access']
            finally:
                proc.stdin.close()
                proc.wait()
                timer.cancel()
            assert proc.returncode == 0, proc.returncode
        assert access['kind'] == kind and access['active'] == (kind == 'preview'), access
        print('Delivery policy PASS', kind)


if __name__ == '__main__':
    run(str(Path(sys.argv[1]).resolve()), sys.argv[2])

"""Create throwaway entitlement fixtures for the desktop test only, in a fresh directory.

Run with the desktop build Python. No signing key is persisted. No fixtures can
activate an ordinary build signed by the release owner.
"""
import argparse
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey


def make(directory):
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
    from delivery_owner import issue, write_ticket

    directory.mkdir(mode=0o700)
    key = Ed25519PrivateKey.generate()
    public = key.public_key().public_bytes(
        serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo
    )
    (directory / 'test-public.pem').write_bytes(public)
    today = datetime.now(timezone.utc).date()
    for name, start, end in [('test', -1, 1), ('renew', -1, 2), ('expired', -7, -2)]:
        ticket = issue(key, '模拟工作室', today + timedelta(days=start), today + timedelta(days=end))
        write_ticket(directory / (name + '.license'), ticket)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('directory', type=Path)
    make(parser.parse_args().directory)

"""Offline release-owner utility. Never bundled with the desktop app.

Only public-key validation runs on the build host. The signing subcommand
requires a separate encrypted Ed25519 PEM and interactive passphrase.
"""

import argparse
import base64
import getpass
import json
import os
import re
import stat
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import (
    Ed25519PrivateKey,
    Ed25519PublicKey,
)

FEATURE = 'biscuit.delivery.v1'


def public_hex(path):
    public = serialization.load_pem_public_key(path.read_bytes())
    if not isinstance(public, Ed25519PublicKey):
        raise TypeError('Expected an Ed25519 public key in a PEM file.')
    return public.public_bytes_raw().hex()


def read_secret(path):
    st = path.lstat()
    if not stat.S_ISREG(st.st_mode) or (
        os.name == 'posix' and (st.st_uid != os.getuid() or st.st_mode & 0o077)
    ):
        raise ValueError('Use an owner-only regular file for the encrypted key.')
    if st.st_size > 8192:
        raise ValueError('Incorrect key file size.')
    pem = path.read_bytes()
    if not pem.startswith(b'-----BEGIN ENCRYPTED PRIVATE KEY-----'):
        raise ValueError('Expected an encrypted PKCS#8 private key.')
    password = getpass.getpass('Signing key passphrase: ').encode()
    secret = serialization.load_pem_private_key(pem, password=password)
    if not isinstance(secret, Ed25519PrivateKey):
        raise TypeError('Expected an Ed25519 signing key.')
    return secret


def issue(secret, team, start, through):
    if (
        not team.strip()
        or len(team) > 80
        or re.search(
            r'[\x00-\x1f\x7f-\x9f\u061c\u200b-\u200f\u2028-\u202e\u2066-\u2069\ud800-\udfff\ufeff]', team
        )
    ):
        raise ValueError('Use a short team identifier without special characters.')
    if not date(1970, 1, 1) <= start <= through < date.max:
        raise ValueError('Invalid UTC date range.')

    def midnight(day):
        return int(datetime.combine(day, datetime.min.time(), tzinfo=timezone.utc).timestamp())

    claims = {
        'team': team.strip(),
        'feature': FEATURE,
        'start': midnight(start),
        'end': midnight(through + timedelta(days=1)),
    }
    encoded = json.dumps(claims, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode()
    signature = base64.b64encode(secret.sign(encoded)).decode('ascii')
    return json.dumps({'claims': claims, 'signature': signature}, ensure_ascii=False) + '\n'


def write_ticket(path, text):
    if path.suffix != '.license':
        raise ValueError('The destination should end in .license.')
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'w', encoding='utf8') as stream:
        stream.write(text)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest='mode', required=True)
    public = modes.add_parser('public', help='read a public PEM for the frozen build')
    public.add_argument('path', type=Path)
    create = modes.add_parser('issue', help='sign a team license offline using UTC dates')
    create.add_argument('--key', type=Path, required=True, help='encrypted signing PEM')
    create.add_argument('--team', required=True, help='opaque team ID, no customer contact details')
    create.add_argument('--start', type=date.fromisoformat, required=True)
    create.add_argument('--through', type=date.fromisoformat, required=True, help='last active day, inclusive')
    create.add_argument('--out', type=Path, required=True)
    args = parser.parse_args()
    try:
        if args.mode == 'public':
            print(public_hex(args.path))
        else:
            ticket = issue(read_secret(args.key), args.team, args.start, args.through)
            write_ticket(args.out, ticket)
            print('Offline license saved. No payment or subscription was created.')
    except (ValueError, TypeError, OSError) as exc:
        parser.error(str(exc))


if __name__ == '__main__':
    main()

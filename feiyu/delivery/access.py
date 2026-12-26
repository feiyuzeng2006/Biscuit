"""A local team entitlement. A preview build never bills or requests a model token.

PyInstaller embeds the release owner's *public* key in a build hook. Frozen
payloads without the expected hook fail closed. Source builds are previews.
"""

import base64
import json
import sys
import time
from pathlib import Path

from .. import permissions, taskstate, verification
from .common import ReviewError, check, digest, encode, label

TEAM_KEY_HEX = getattr(sys, '_biscuit_delivery_key', '' if getattr(sys, 'frozen', False) else None)
FEATURE = 'biscuit.delivery.v1'
MAX_LICENSE = 8192


def _path():
    return Path(permissions.STORE).absolute().parent / 'delivery.license'


def _ticket(raw):
    check(TEAM_KEY_HEX is not None, '预览版无需激活。')
    check(TEAM_KEY_HEX, '此版本无法验证团队授权。')
    check(type(raw) is bytes and 0 < len(raw) <= MAX_LICENSE, '请使用 8 KiB 以内的团队授权文件。')
    try:
        from cryptography.exceptions import InvalidSignature
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
    except ImportError:
        raise ReviewError('此版本无法验证团队授权。') from None
    try:
        ticket = json.loads(raw)
        claims = ticket['claims']
        check(
            type(ticket) is dict
            and set(ticket) == {'claims', 'signature'}
            and type(claims) is dict
            and set(claims) == {'feature', 'team', 'start', 'end'},
            '请使用完整的 Biscuit 团队授权文件。',
        )
        public = Ed25519PublicKey.from_public_bytes(bytes.fromhex(TEAM_KEY_HEX))
        public.verify(base64.b64decode(ticket['signature'], validate=True), encode(claims))
        check(
            claims['feature'] == FEATURE
            and type(claims['start']) is int
            and type(claims['end']) is int
            and 0 <= claims['start'] < claims['end'] <= 253402300799,
            '此授权不适用于交付验收。',
        )
        label(claims['team'], 80, '团队名称')
        now = time.time()
        check(claims['start'] <= now, '授权尚未生效，请检查起始日期和本机时间。')
        check(now < claims['end'], '团队授权已到期。原有记录仍可查看和导出。')
        return ticket
    except (ValueError, KeyError, TypeError, InvalidSignature, RecursionError, OverflowError):
        raise ReviewError('团队授权格式或签名不符，请核对文件。') from None


def entitlement():
    if TEAM_KEY_HEX is None:
        return {'kind': 'preview', 'active': True, 'label': '团队预览 · 未计费'}
    try:
        data, _ = verification._read_safe(_path(), MAX_LICENSE)
        claims = _ticket(data)['claims']
        return {'kind': 'team', 'active': True, 'label': '团队版', 'end': claims['end']}
    except (ReviewError, ValueError, OSError):
        return {'kind': 'inactive', 'active': False, 'label': '团队授权不可用'}


def require_active():
    check(entitlement()['active'], '团队授权不可用。既有记录仍可查看和导出。')


def _prior(root):
    path = _path()
    check(path.resolve() == path and root not in path.parents, '团队授权必须保存在项目外的个人配置目录中。')
    try:
        data, _ = verification._read_safe(path, MAX_LICENSE)
        return digest(data)
    except FileNotFoundError:
        return ''
    except (OSError, ValueError):
        raise ReviewError('无法核对本机授权文件，请检查文件和目录权限。') from None


def inspect(root, text):
    check(isinstance(text, str) and len(text) <= MAX_LICENSE, '请选择团队授权文件。')
    raw = text.encode()
    claims = _ticket(raw)['claims']
    existing = _prior(root)
    return {**claims, 'replacing': bool(existing)}, (raw, existing)


def activate(root, raw, existing):
    ticket = _ticket(raw)
    check(existing == _prior(root), '本机授权已经变化，请重新选择文件。')
    taskstate.atomic_json(_path(), ticket)
    return entitlement()

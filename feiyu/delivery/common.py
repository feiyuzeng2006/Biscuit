"""Types shared by the local inspector, executor and evidence store."""

import hashlib
import json
import math
import re
import time
import uuid

from .. import taskstate


class ReviewError(Exception):
    """Messages are safe to show to a user. Never interpolate Git or subprocess output."""


class Cancelled(ReviewError):
    def __init__(self):
        super().__init__('已停止验收。没有将未完成的检查计为通过。')


def check(condition, message):
    if not condition:
        raise ReviewError(message)


def stamp():
    return int(time.time() * 1000)


def new_id():
    return uuid.uuid4().hex


def identifier(value):
    check(isinstance(value, str) and re.fullmatch('[a-f0-9]{32}', value), '请选择有效的验收记录。')
    return value


def digest(data):
    return hashlib.sha256(data).hexdigest()


def encode(value):
    return json.dumps(value, allow_nan=False, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode(
        'utf-8'
    )


def fingerprint(value):
    return digest(encode(value))


# Bidirectional overrides, unpaired surrogates and other invisible controls should
# never make two different review targets look alike in the approval dialog.
_CONTROL = re.compile(r'[\x00-\x1f\x7f-\x9f\u061c\u200b-\u200f\u2028-\u202e\u2066-\u2069\ud800-\udfff\ufeff]')


def label(value, size=200, name='内容', *, optional=False):
    check(
        isinstance(value, str)
        and not _CONTROL.search(value)
        and (optional or value.strip())
        and len(value.strip()) <= size,
        f'{name}须为单行，长度{"不超过" if optional else "为 1 到"} {size} 个字符。',
    )
    return value.strip()


def relative(value):
    check(
        isinstance(value, str)
        and value
        and len(value) <= 1024
        and not _CONTROL.search(value)
        and value == value.strip(),
        '只支持项目内的普通路径。',
    )
    try:
        parts = taskstate.local_relative_path(value).parts
    except ValueError:
        raise ReviewError('路径需相对项目根目录，不能含有 .. 或重复斜杠。') from None
    check(all(p.lower() != '.git' and p == p.strip() for p in parts), '请检查相对路径。')
    return value


def _pairs(items):
    out = dict(items)
    check(len(items) == len(out), 'JSON 里有重复的键。')
    return out


def _finite(value, depth=0):
    check(depth <= 16, 'JSON 嵌套过深，请减少到 16 层以内。')
    if isinstance(value, dict):
        for item in value.values():
            _finite(item, depth + 1)
    elif isinstance(value, list):
        for item in value:
            _finite(item, depth + 1)
    elif isinstance(value, (float, int)):
        check(abs(value) <= 2**53 - 1 and math.isfinite(value), '数值超出安全比较范围。')


def parse_json(text, name, limit=4096):
    check(isinstance(text, str) and 0 < len(text) <= limit, f'{name}应为 JSON，最长 {limit} 个字符。')
    try:
        value = json.loads(text, object_pairs_hook=_pairs)
        _finite(value)
        encode(value)  # also rejects isolated surrogate escapes
        return value
    except (ValueError, RecursionError, OverflowError):
        raise ReviewError(f'请检查{name}的 JSON 格式。字符串需要使用英文双引号。') from None


def equivalent(left, right):
    # JSON has one numeric type, but false != 0 and true != 1 even inside arrays.
    if isinstance(left, dict) and isinstance(right, dict):
        return left.keys() == right.keys() and all(equivalent(v, right[k]) for k, v in left.items())
    if isinstance(left, list) and isinstance(right, list):
        return len(left) == len(right) and all(equivalent(a, b) for a, b in zip(left, right))
    if type(left) in (int, float) and type(right) in (int, float):
        return left == right
    return type(left) is type(right) and left == right
